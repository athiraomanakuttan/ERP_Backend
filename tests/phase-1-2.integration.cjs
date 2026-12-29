// Integration regression tests for EMS-01/02/03/04/11/12.
// Always create a disposable replica set; never connect to the application's configured database.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
process.env.NODE_ENV = 'test';
process.env.API_PREFIX = '/api/v1';
process.env.BCRYPT_SALT_ROUNDS = '4';
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET = crypto.randomBytes(32).toString('hex');
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require(process.env.EMS_MONGO_MEMORY_MODULE || 'mongodb-memory-server');
const { createApp } = require('../dist/app');
const { signAccessToken } = require('../dist/utils/jwt');
const { Employee } = require('../dist/models/Employee.model');
const { Permission } = require('../dist/models/Permission.model');
const { Role } = require('../dist/models/Role.model');
const { Project } = require('../dist/models/Project.model');
const { Task } = require('../dist/models/Task.model');
const { TaskWorkSession } = require('../dist/models/TaskWorkSession.model');
const { Customer } = require('../dist/models/Customer.model');
const { Invoice } = require('../dist/models/Invoice.model');
const { Payment } = require('../dist/models/Payment.model');
const { AttendanceSession } = require('../dist/models/Attendance.model');
const { LeaveRequest } = require('../dist/models/Leave.model');
const { paymentRepository } = require('../dist/repositories/PaymentRepository');
const id = () => new mongoose.Types.ObjectId();
const str = x => String(x._id ?? x);
let cases = 0;
async function check(name, fn) {
  await fn();
  console.log('PASS:', name);
  cases++;
}
(async () => {
  const replica = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  let server;
  try {
    await mongoose.connect(replica.getUri('ems_phase12_disposable'));
    await Promise.all([Employee, Permission, Role, Project, Task, TaskWorkSession, Customer, Invoice, Payment, AttendanceSession, LeaveRequest].map(m => m.init()));
    server = createApp().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port + '/api/v1';
    const token = e => signAccessToken({ sub: str(e), isAdmin: e.isAdmin, sessionVersion: e.sessionVersion ?? 0 });
    async function request(employee, method, path, body) {
      const res = await fetch(base + path, { method, headers: { Authorization: 'Bearer ' + token(employee), 'Content-Type': 'application/json' }, ...(body === undefined ? {} : {body:JSON.stringify(body)}) });
      return { status: res.status, body: await res.json() };
    }
    const permissions = new Map();
    for (const key of ['tasks:view_assigned','tasks:view_all','tasks:approve','tasks:reject','projects:view_assigned','projects:view_all','employees:view_assigned','employees:create','employees:view_all','reports:view','work-summary:view']) {
      const [module,action] = key.split(':');
      permissions.set(key, (await Permission.create({module,action,key}))._id);
    }
    const role = (name, keys, system=false) => Role.create({name,permissions:keys.map(k=>permissions.get(k)),isSystemRole:system});
    const adminRole = await role('Admin', [], true);
    const staffRole = await role('Scoped staff',['tasks:view_assigned','projects:view_assigned','employees:view_assigned','employees:create','reports:view','work-summary:view']);
    const supervisorRole = await role('Reviewer',['tasks:view_assigned','tasks:approve','tasks:reject','projects:view_assigned','employees:view_assigned']);
    const higherRole = await role('Broad visibility',['tasks:view_all','projects:view_all','employees:view_all']);
    const lowerRole = await role('Limited staff',['tasks:view_assigned']);
    const branch = id();
    const employee = (firstName, selectedRole, extra={}) => Employee.create({firstName,lastName:'Test',dateOfBirth:'1995-01-01',phone:'1234567890',email:firstName.toLowerCase()+'@example.test',address:'Test address',joiningDate:'2025-01-01',role:selectedRole._id,branch,passwordHash:'TestPassword!123',...extra});
    const reviewer = await employee('Reviewer',supervisorRole);
    const admin = await employee('Administrator',adminRole,{isAdmin:true,reportingManager:reviewer._id});
    const a = await employee('Alice',staffRole,{teamLead:reviewer._id});
    const b = await employee('Bob',staffRole,{teamLead:reviewer._id});
    const subordinate = await employee('Casey',lowerRole,{reportingManager:a._id});
    const client = id();
    const project = await Project.create({name:'Shared project',clientCompany:client,teamMembers:[a._id,b._id,admin._id],projectManager:reviewer._id,createdBy:admin._id});
    const outsiderProject = await Project.create({name:'Restricted project',clientCompany:id(),teamMembers:[b._id],createdBy:admin._id});
    const task = await Task.create({title:'Alice approval task',project:project._id,assignees:[a._id],status:'in_progress',createdBy:admin._id});
    const taskB = await Task.create({title:'Bob private task',project:project._id,assignees:[b._id],status:'in_progress',createdBy:admin._id});
    const outside = await Task.create({title:'Restricted task',project:outsiderProject._id,assignees:[b._id],createdBy:admin._id});
    await check('EMS-01: pending task completion cannot be repeated or cancelled',async()=>{
      let r=await request(a,'PATCH','/tasks/'+str(task)+'/status',{status:'completed'});
      assert.equal(r.status,200,JSON.stringify(r.body));
      assert.equal((await Task.findById(task._id)).status,'pending_approval');
      for(const status of ['completed','cancelled','in_progress']){
        r=await request(a,'PATCH','/tasks/'+str(task)+'/status',{status});assert.equal(r.status,409,JSON.stringify(r.body));
      }
      r=await request(admin,'PATCH','/tasks/'+str(task)+'/status',{status:'completed'});
      assert.equal(r.status,409);
      assert.equal((await Task.findById(task._id)).status,'pending_approval');
    });
    await check('Independent approver can approve; employee cannot change completed task',async()=>{
      const r=await request(reviewer,'PATCH','/tasks/'+str(task)+'/approval',{decision:'approve'});
      assert.equal(r.status,200,JSON.stringify(r.body));
      const updated=await Task.findById(task._id);
      assert.equal(updated.status,'completed');assert.equal(str(updated.approvedBy),str(reviewer));
      assert.equal((await request(a,'PATCH','/tasks/'+str(task)+'/status',{status:'in_progress'})).status,403);
    });
    await check('Admin who worked on a task cannot directly self-approve',async()=>{
      const own=await Task.create({title:'Admin own work',project:project._id,assignees:[admin._id],status:'in_progress',createdBy:admin._id});
      let r=await request(admin,'PATCH','/tasks/'+str(own)+'/status',{status:'completed'});
      assert.equal(r.status,200,JSON.stringify(r.body));
      assert.equal((await Task.findById(own._id)).status,'pending_approval');
      r=await request(admin,'PATCH','/tasks/'+str(own)+'/approval',{decision:'approve'});assert.equal(r.status,403);
      r=await request(reviewer,'PATCH','/tasks/'+str(own)+'/approval',{decision:'approve'});assert.equal(r.status,200,JSON.stringify(r.body));
    });
    await check('Server prevents concurrent approval decisions from overwriting one another',async()=>{
      const target=await Task.create({title:'Concurrent approval',project:project._id,assignees:[a._id],status:'pending_approval',pendingApprover:reviewer._id,submittedBy:a._id,createdBy:admin._id});
      const outcomes=await Promise.all(['approve','reopen'].map(decision=>request(reviewer,'PATCH','/tasks/'+str(target)+'/approval',{decision})));
      assert.equal(outcomes.filter(r=>r.status===200).length,1,JSON.stringify(outcomes));
      assert.ok(['completed','reopened'].includes((await Task.findById(target._id)).status));
    });
    const start=new Date('2026-11-01T09:00:00Z'),end=new Date('2026-11-01T10:00:00Z');
    await TaskWorkSession.create([{task:task._id,employee:a._id,startTime:start,endTime:end,durationSeconds:3600},{task:taskB._id,employee:b._id,startTime:start,endTime:end,durationSeconds:3600},{task:task._id,employee:b._id,startTime:start,endTime:end,durationSeconds:3600}]);
    await check('EMS-04: assigned project work-time results and summary enforce task and employee scope',async()=>{
      const r=await request(a,'GET','/work-time?project='+str(project));
      assert.equal(r.status,200,JSON.stringify(r.body));
      assert.equal(r.body.data.length,1);assert.equal(str(r.body.data[0].task),str(task));assert.equal(str(r.body.data[0].employee),str(a));
      assert.equal(r.body.meta.summary.totalSeconds,3600);
      assert.equal((await request(a,'GET','/work-time?project='+str(project)+'&task='+str(taskB))).status,403);
      assert.equal((await request(a,'GET','/work-time?project='+str(project)+'&employee='+str(b))).status,403);
      assert.equal((await request(a,'GET','/tasks/'+str(task)+'/timer/total/'+str(b))).status,403);
      assert.equal((await request(a,'GET','/work-summary?employeeId='+str(b))).status,403);
      const all=await request(admin,'GET','/work-time?project='+str(project));
      assert.equal(all.status,200);assert.equal(all.body.data.length,3);
    });
    await AttendanceSession.create([{employee:subordinate._id,workDate:'2026-11-01',checkInTime:start,checkOutTime:end},{employee:b._id,workDate:'2026-11-01',checkInTime:start,checkOutTime:end}]);
    await LeaveRequest.create([{employee:subordinate._id,leaveType:id(),startDate:start,endDate:end,status:'approved'},{employee:b._id,leaveType:id(),startDate:start,endDate:end,status:'approved'}]);
    await check('EMS-11: legacy report routes do not expose employees/tasks/projects outside assigned scope',async()=>{
      const employees=await request(a,'GET','/reports/employees');
      assert.equal(employees.status,200,JSON.stringify(employees.body));assert.deepEqual(employees.body.data.map(str),[str(subordinate)]);
      const attendance=await request(a,'GET','/reports/attendance');assert.equal(attendance.status,200);assert.equal(attendance.body.data.length,1);assert.equal(str(attendance.body.data[0].employee),str(subordinate));
      const leaves=await request(a,'GET','/reports/leaves');assert.equal(leaves.status,200);assert.equal(leaves.body.data.length,1);assert.equal(str(leaves.body.data[0].employee),str(subordinate));
      const tasks=await request(a,'GET','/reports/tasks');assert.equal(tasks.status,200);assert.ok(tasks.body.data.every(t=>str(t)!==str(taskB)&&str(t)!==str(outside)));
      const projects=await request(a,'GET','/reports/projects');assert.equal(projects.status,200);assert.deepEqual(projects.body.data.map(str),[str(project)]);
      assert.equal((await request(a,'GET','/reports/client-companies')).status,403);
    });
    await check('EMS-12: employee creation rejects privilege escalation and allows scoped lower role',async()=>{
      const input={firstName:'New',lastName:'Tester',dateOfBirth:'1994-01-01',phone:'+919876543210',email:'new@example.test',address:'Test address',joiningDate:'2026-01-01',role:str(higherRole),branch:String(branch),initialPassword:'Strong123!Password'};
      let r=await request(a,'POST','/employees',input);
      assert.equal(r.status,403,JSON.stringify(r.body));assert.equal(await Employee.countDocuments({email:input.email}),0);
      r=await request(a,'POST','/employees',{...input,role:str(lowerRole)});
      assert.equal(r.status,201,JSON.stringify(r.body));
      assert.equal(str((await Employee.findOne({email:input.email})).reportingManager),str(a));
    });
    const customer=await Customer.create({customerType:'individual',primaryContactName:'Test Customer',contactNumber:'1234567890',email:'customer@example.test',vatNumber:'TESTVAT',currency:'OMR',createdBy:admin._id});
    let sequence=0;
    const newInvoice=(status='issued', total=100)=>Invoice.create({customer:customer._id,customerName:'Test Customer',customerEmail:'customer@example.test',currency:'OMR',invoiceNumber:'TEST-'+(++sequence),invoiceDate:start,terms:'net_15',dueDate:end,salesPerson:'Test',companyName:'Test',subject:'Test',vatPercent:0,items:[{itemName:'Test',quantity:1,rate:total,total}],subtotal:total,totalBeforeVat:total,vatAmount:0,grandTotal:total,amountPaid:0,balanceDue:total,status,createdBy:admin._id});
    const paymentData=(invoice,amount,paymentId)=>({invoice:str(invoice),paymentId,amountReceived:amount,bankCharges:0,paymentDate:start.toISOString(),paymentMode:'cash',paymentReceivedOn:start.toISOString()});
    const verifyBalance=async(invoice,amount,rows)=>{
      const current=await Invoice.findById(invoice._id);
      assert.equal(current.amountPaid,amount);assert.equal(current.balanceDue,100-amount);
      assert.equal(await Payment.countDocuments({invoice:invoice._id}),rows);
      return current;
    };
    await check('EMS-02: overpayment, draft and cancelled invoices do not leave payment rows',async()=>{
      for(const status of ['issued','draft','cancelled']){
        const invoice=await newInvoice(status);
        const r=await request(admin,'POST','/payments',paymentData(invoice,status==='issued'?120:10,'REJECT-'+status));
        assert.equal(r.status,400,JSON.stringify(r.body));await verifyBalance(invoice,0,0);
      }
    });
    await check('EMS-03: simultaneous partial payments preserve both amounts and correct balance',async()=>{
      const invoice=await newInvoice();
      const results=await Promise.all([request(admin,'POST','/payments',paymentData(invoice,40,'FIRST')),request(admin,'POST','/payments',paymentData(invoice,50,'SECOND'))]);
      assert.deepEqual(results.map(r=>r.status),[201,201],JSON.stringify(results));const current=await verifyBalance(invoice,90,2);
      assert.equal(current.status,'partially_paid');
    });
    await check('OMR third-decimal precision is preserved in invoices and payment history',async()=>{
      const invoice=await newInvoice('issued',1.005);
      let r=await request(admin,'POST','/payments',paymentData(invoice,0.004,'OMR-FILS-A'));
      assert.equal(r.status,201,JSON.stringify(r.body));assert.equal(r.body.data.amountReceived,0.004);
      let current=await Invoice.findById(invoice._id);assert.equal(current.balanceDue,1.001);assert.equal(current.amountPaid,0.004);
      r=await request(admin,'POST','/payments',paymentData(invoice,1.001,'OMR-FILS-B'));
      assert.equal(r.status,201,JSON.stringify(r.body));
      current=await Invoice.findById(invoice._id);assert.equal(current.balanceDue,0);assert.equal(current.amountPaid,1.005);assert.equal(current.status,'paid');
      r=await request(admin,'GET','/invoices/'+str(invoice));assert.equal(r.status,200);assert.equal(r.body.data.balanceDue,0);assert.equal(r.body.data.amountPaid,1.005);
      r=await request(admin,'GET','/payments?invoice='+str(invoice));assert.equal(r.status,200);assert.deepEqual(r.body.data.map(x=>x.amountReceived).sort((a,b)=>a-b),[0.004,1.001]);
    });
    await check('Only one concurrent payment may consume the remaining balance',async()=>{
      const invoice=await newInvoice();
      const results=await Promise.all([request(admin,'POST','/payments',paymentData(invoice,70,'OVER-A')),request(admin,'POST','/payments',paymentData(invoice,70,'OVER-B'))]);
      assert.equal(results.filter(r=>r.status===201).length,1,JSON.stringify(results));await verifyBalance(invoice,70,1);
    });
    await check('Duplicate payment ID cannot debit two invoices or leave orphan rows',async()=>{
      const one=await newInvoice(),two=await newInvoice();
      const responses=await Promise.all([request(admin,'POST','/payments',paymentData(one,20,'DUPLICATE')),request(admin,'POST','/payments',paymentData(two,20,'DUPLICATE'))]);
      assert.equal(responses.filter(x=>x.status===201).length,1,JSON.stringify(responses));
      assert.equal(await Payment.countDocuments({paymentId:'DUPLICATE'}),1);
      await verifyBalance(one,responses[0].status===201?20:0,responses[0].status===201?1:0);
      await verifyBalance(two,responses[1].status===201?20:0,responses[1].status===201?1:0);
    });
    await check('Payment insert failure rolls back the invoice increment',async()=>{
      const invoice=await newInvoice();
      const original=paymentRepository.createInTransaction;
      try{
        paymentRepository.createInTransaction=async()=>{throw new Error('Intentional test-only insert failure')};
        const response=await request(admin,'POST','/payments',paymentData(invoice,20,'ROLLBACK'));
        assert.equal(response.status,500,JSON.stringify(response.body));
      } finally {paymentRepository.createInTransaction=original;}
      await verifyBalance(invoice,0,0);
    });
    await check('Cancel and concurrent payment cannot produce a paid cancelled invoice',async()=>{
      const invoice=await newInvoice();
      const [cancel,pay]=await Promise.all([request(admin,'PATCH','/invoices/'+str(invoice)+'/cancel'),request(admin,'POST','/payments',paymentData(invoice,40,'CANCEL-RACE'))]);
      const saved=await Invoice.findById(invoice._id);
      if(pay.status===201){assert.notEqual(saved.status,'cancelled');await verifyBalance(invoice,40,1);assert.notEqual(cancel.status,200);}
      else{assert.equal(saved.status,'cancelled');await verifyBalance(invoice,0,0);}
    });
    console.log('All '+cases+' API/database regression cases passed.');
  } finally {
    if(server) await new Promise(resolve=>server.close(resolve));
    await mongoose.disconnect();
    await replica.stop();
  }
})().catch(e=>{console.error(e);process.exitCode=1});
