// Isolated regression tests. Exercise built service code with in-memory repository stubs.
// These tests complement, but do not replace, the disposable MongoDB integration suite.
const assert=require('node:assert/strict');
const mongoose=require('mongoose');
const {taskService}=require('../dist/services/task.service');
const {taskRepository}=require('../dist/repositories/TaskRepository');
const {taskWorkSessionRepository}=require('../dist/repositories/TaskWorkSessionRepository');
const {projectRepository}=require('../dist/repositories/ProjectRepository');
const {employeeRepository}=require('../dist/repositories/EmployeeRepository');
const {roleRepository}=require('../dist/repositories/RoleRepository');
const {notificationService}=require('../dist/services/notification.service');
const {workTimeService}=require('../dist/services/workTime.service');
const {employeeService}=require('../dist/services/employee.service');
const {reportService}=require('../dist/services/report.service');
const {paymentService}=require('../dist/services/payment.service');
const {invoiceRepository}=require('../dist/repositories/InvoiceRepository');
const {paymentRepository}=require('../dist/repositories/PaymentRepository');
const {AttendanceSession}=require('../dist/models/Attendance.model');
const {LeaveRequest}=require('../dist/models/Leave.model');
const {Task}=require('../dist/models/Task.model');
const {runPaymentTransaction}=require('../dist/utils/paymentTransaction');
const {WorkStateLock}=require('../dist/models/WorkStateLock.model');
WorkStateLock.updateOne=async()=>({matchedCount:1});
mongoose.connection.transaction=async callback=>callback({inTransaction:()=>true});
taskWorkSessionRepository.closeRunningForTask=async()=>{};
let count=0;
async function check(name,fn){await fn();count++;console.log('PASS:',name);}
const admin={id:'000000000000000000000001',isAdmin:true,permissionKeys:[]};
const a={id:'000000000000000000000002',isAdmin:false,permissionKeys:['tasks:view_assigned','projects:view_assigned','employees:view_assigned','employees:create','reports:view']};
const b={id:'000000000000000000000003',isAdmin:false,permissionKeys:['tasks:view_assigned']};
const reviewer={id:'000000000000000000000004',isAdmin:false,permissionKeys:['tasks:view_assigned','tasks:approve','tasks:reject']};
const t1='000000000000000000000011',t2='000000000000000000000012',p1='000000000000000000000021',sub='000000000000000000000005';
let record;
const resetTask=()=>{record={_id:t1,project:p1,title:'Example',status:'in_progress',assignees:[a.id],updatedAt:new Date(1000)};};
notificationService.notify=async()=>{};
taskRepository.findByIdScoped=async()=>({...record});
taskRepository.findByIdPopulatedScoped=async()=>({...record});
taskRepository.findById=async()=>({...record});
taskRepository.findByIdPopulated=async()=>({...record});
taskRepository.transitionStatus=async (id,status,update,updatedAt)=>{
  if(record.status!==status || record.updatedAt.getTime()!==updatedAt.getTime())return null;
  Object.assign(record,update.$set);
  for(const k of Object.keys(update.$unset||{})) delete record[k];
  record.updatedAt=new Date(record.updatedAt.getTime()+1);
  return {...record};
};
projectRepository.findManagedIds=async()=>[];
employeeRepository.findById=async id=>id===reviewer.id?{_id:id,status:'active',role:'roleReviewer'}:id===admin.id?{_id:id,status:'active',isAdmin:true,reportingManager:reviewer.id}:{_id:id,status:'active',teamLead:reviewer.id};
employeeRepository.findAdmin=async()=>({_id:admin.id});
roleRepository.findWithPermissions=async()=>({permissions:[{key:'tasks:approve',isDeleted:false}]});
taskWorkSessionRepository.hasWorkedOnTask=async()=>false;
taskWorkSessionRepository.findRunningForEmployee=async()=>null;
(async()=>{
await check('EMS-01: duplicate completion and pending status mutation blocked',async()=>{
 resetTask(); const first=await taskService.changeStatus(a,t1,'completed');
 assert.equal(first.status,'pending_approval');assert.equal(record.pendingApprover,reviewer.id);
 await assert.rejects(()=>taskService.changeStatus(a,t1,'completed'),/pending approval/);
 await assert.rejects(()=>taskService.changeStatus(a,t1,'cancelled'),/pending approval/);
 await assert.rejects(()=>taskService.changeStatus(admin,t1,'completed'),/pending approval/);
 assert.equal(record.status,'pending_approval');assert.equal(record.approvedBy,undefined);
});
await check('Independent reviewer approval and completed-task lock',async()=>{
 const approved=await taskService.decideApproval(reviewer,t1,'approve');
 assert.equal(approved.status,'completed');assert.equal(approved.approvedBy,reviewer.id);
 await assert.rejects(()=>taskService.changeStatus(a,t1,'in_progress'),/locked/);
});
await check('Admin self-completion routes to a separate approver',async()=>{
 resetTask();record.assignees=[admin.id];await taskService.changeStatus(admin,t1,'completed');
 assert.equal(record.status,'pending_approval');assert.equal(record.pendingApprover,reviewer.id);
 await assert.rejects(()=>taskService.decideApproval(admin,t1,'approve'),/yourself/);
});
await check('Historical task worker cannot approve after removal from assignees',async()=>{
 resetTask();record.status='pending_approval';record.pendingApprover=reviewer.id;record.submittedBy=a.id;
 taskWorkSessionRepository.hasWorkedOnTask=async(_,emp)=>emp===reviewer.id;
 await assert.rejects(()=>taskService.decideApproval(reviewer,t1,'approve'),/yourself/);
 taskWorkSessionRepository.hasWorkedOnTask=async()=>false;
});
await check('Competing approval decisions have one winner',async()=>{
 resetTask();record.status='pending_approval';record.submittedBy=a.id;record.pendingApprover=reviewer.id;
 const outcomes=await Promise.allSettled([taskService.decideApproval(reviewer,t1,'approve'),taskService.decideApproval(reviewer,t1,'reopen')]);
 assert.equal(outcomes.filter(x=>x.status==='fulfilled').length,1);
});
await check('EMS-04: scoped work-time forwards mandatory task/employee filters',async()=>{
 projectRepository.findByIdPopulatedScoped=async()=>({_id:p1});
 taskRepository.visibleTaskIdsForProject=async()=>[t1];
 employeeRepository.findIdsScoped=async()=>[sub];
 const filters=await new Promise((resolve,reject)=>{taskWorkSessionRepository.listDetailed=async f=>{resolve(f);return {items:[]}};workTimeService.list(a,{project:p1},{}).catch(reject)});
 assert.deepEqual(filters.allowedTaskIds,[t1]);assert.deepEqual(filters.allowedEmployeeIds,[a.id,sub]);
 await assert.rejects(()=>workTimeService.list(a,{project:p1,task:t2},{}),/access to this task/);
 await assert.rejects(()=>workTimeService.list(a,{project:p1,employee:b.id},{}),/access to this employee/);
});
await check('Work-time repository intersects allowed scope instead of overriding filters',async()=>{
 const orig=Task.find;
 try{
  Task.find=()=>({distinct:async()=>[new mongoose.Types.ObjectId(t1),new mongoose.Types.ObjectId(t2)]});
  const query=await taskWorkSessionRepository.buildFilter({project:p1,allowedTaskIds:[t1],allowedEmployeeIds:[a.id]});
  assert.deepEqual(query.$and.map(x=>Object.fromEntries(Object.entries(x).map(([k,v])=>[k,v.$in.map(String)]))),[{task:[t1]},{employee:[a.id]}]);
  const empty=await taskWorkSessionRepository.buildFilter({project:p1,allowedTaskIds:[],allowedEmployeeIds:[]});
  assert.deepEqual(empty.$and,[{task:{$in:[]}},{employee:{$in:[]}}]);
 }finally{Task.find=orig}
});
await check('Own time remains available, unrelated employee time is blocked',async()=>{
 resetTask();employeeRepository.findByIdPopulatedScoped=async()=>null;
 taskWorkSessionRepository.totalSecondsForTaskEmployee=async()=>3600;
 assert.equal((await taskService.getTotalTime(a,t1,a.id)).totalSeconds,3600);
 await assert.rejects(()=>taskService.getTotalTime(a,t1,b.id),/permission/);
});
await check('EMS-11: legacy reports use assigned scopes and deny absent visibility',async()=>{
 let q;employeeRepository.paginatePopulated=async x=>(q=x,{items:[]});
 await reportService.employees(a,{search:'test'},{});assert.deepEqual(q.$or,[{reportingManager:a.id},{teamLead:a.id}]);assert.deepEqual(q.isAdmin,{$ne:true});assert.ok(q.$and);
 await assert.rejects(()=>reportService.employees(b,{},{}),/visibility/);
 taskRepository.paginatePopulated=async x=>(q=x,{items:[]});
 await reportService.tasks(a,{project:p1},{});assert.ok(q.$or.some(x=>x.assignees===a.id));
 projectRepository.paginatePopulated=async x=>(q=x,{items:[]});
 await reportService.projects(a,{},{});assert.ok(q.$or.some(x=>x.teamMembers===a.id));
 for(const [model,method] of [[AttendanceSession,'attendance'],[LeaveRequest,'leaves']]){
   model.find=x=>{q=x;return {sort(){return this},skip(){return this},limit(){return this},populate:async()=>[]}};
   model.countDocuments=async()=>0;
   await reportService[method](a,{employee:b.id},{});assert.deepEqual(q.employee,{$in:[]});
   await reportService[method](a,{},{});assert.deepEqual(q.employee,{$in:[sub]});
 }
});
await check('EMS-12: role escalation rejected, scoped employee creation retained',async()=>{
 roleRepository.findWithPermissions=async()=>({permissions:[{key:'tasks:view_all'}],isSystemRole:false});
 employeeRepository.findByEmail=async()=>null;let created;
 employeeRepository.create=async x=>(created=x,x);
 const input={email:'test@example.test',role:'r',initialPassword:'test'};
 await assert.rejects(()=>employeeService.create(input,a),/permissions beyond your own/);assert.equal(created,undefined);
 roleRepository.findWithPermissions=async()=>({permissions:[{key:'tasks:view_assigned'}],isSystemRole:false});
 await employeeService.create(input,a);assert.equal(created.reportingManager,a.id);
});
let ledger=[],invoice,queue=Promise.resolve(),failInsert=false;
mongoose.connection.transaction=async callback=>{
 const job=queue.then(async()=>{
  const snapshot={...invoice};const oldLedger=ledger.slice();
  try{return await callback({inTransaction:()=>true});}
  catch(e){invoice=snapshot;ledger=oldLedger;throw e;}
 });
 queue=job.catch(()=>{});return job;
};
invoiceRepository.findForPayment=async()=>({...invoice});
invoiceRepository.updatePaymentState=async(old,delta,session)=>{
 assert.equal(session.inTransaction(),true);
 assert.equal(invoice.amountPaid,old.amountPaid);
 Object.assign(invoice,delta);return {...invoice};
};
paymentRepository.findByPaymentId=async id=>ledger.find(p=>p.paymentId===id);
paymentRepository.createInTransaction=async (row,session)=>{assert.equal(session.inTransaction(),true);if(failInsert)throw new Error('insert failed');ledger.push(row);return row};
const resetInvoice=(status='issued',total=100)=>{invoice={_id:'invoice',customer:'customer',status,amountPaid:0,balanceDue:total,grandTotal:total};ledger=[];};
const pay=(amount,paymentId)=>paymentService.create({invoice:'invoice',amountReceived:amount,paymentId,bankCharges:0},admin.id);
await check('EMS-02: invalid overpayment, cancelled or draft invoice never inserts a payment',async()=>{
 for(const [state,amount] of [['issued',120],['cancelled',10],['draft',10]]){
  resetInvoice(state);await assert.rejects(()=>pay(amount,'test'),/invoice|Issue/i);assert.equal(ledger.length,0);assert.equal(invoice.amountPaid,0);
 }
});
await check('EMS-03: serialized transaction callbacks preserve both payments',async()=>{
 resetInvoice();await Promise.all([pay(40,'p1'),pay(50,'p2')]);assert.equal(invoice.amountPaid,90);assert.equal(invoice.balanceDue,10);assert.equal(ledger.length,2);
});
await check('Fils precision: 1.005 less 0.004 leaves 1.001; second payment closes invoice',async()=>{
 resetInvoice('issued',1.005);await pay(0.004,'a');assert.equal(invoice.balanceDue,1.001);await pay(1.001,'b');assert.equal(invoice.balanceDue,0);assert.equal(invoice.amountPaid,1.005);assert.equal(invoice.status,'paid');assert.deepEqual(ledger.map(x=>x.amountReceived),[0.004,1.001]);
});
await check('Duplicate ID and later overpayment do not double-charge',async()=>{
 resetInvoice();await pay(70,'duplicate');await assert.rejects(()=>pay(10,'duplicate'),/already exists/);await assert.rejects(()=>pay(70,'overpay'),/exceeds/);assert.equal(invoice.amountPaid,70);assert.equal(ledger.length,1);
});
await check('Insert failure rolls back prior invoice write in transaction mock',async()=>{
 resetInvoice();failInsert=true;try{await assert.rejects(()=>pay(20,'test'),/insert failed/);}finally{failInsert=false;}assert.equal(invoice.amountPaid,0);assert.equal(invoice.balanceDue,100);assert.equal(ledger.length,0);
});
await check('Unsupported standalone transaction produces clear failure without unsafe fallback',async()=>{
 const original=mongoose.connection.transaction;
 try{mongoose.connection.transaction=async()=>{throw Object.assign(new Error('Transaction numbers are only allowed on a replica set member or mongos'),{code:20})};await assert.rejects(()=>runPaymentTransaction(async()=>{}),e=>e.statusCode===503&&/replica set/.test(e.message));}
 finally{mongoose.connection.transaction=original;}
});
console.log('All '+count+' isolated regression checks passed.');
})().catch(error=>{console.error(error);process.exitCode=1});
