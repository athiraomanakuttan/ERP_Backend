// Disposable replica-set HTTP integration tests. Never uses the configured EMS database.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
process.env.NODE_ENV='test';process.env.API_PREFIX='/api/v1';process.env.BCRYPT_SALT_ROUNDS='4';
process.env.JWT_SECRET=crypto.randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET=crypto.randomBytes(32).toString('hex');
const mongoose=require('mongoose');
const {MongoMemoryReplSet}=require(process.env.EMS_MONGO_MEMORY_MODULE||'mongodb-memory-server');
const {createApp}=require('../dist/app');
const {signAccessToken}=require('../dist/utils/jwt');
const {Employee}=require('../dist/models/Employee.model');
const {Role}=require('../dist/models/Role.model');
const {Permission}=require('../dist/models/Permission.model');
const {Branch}=require('../dist/models/Branch.model');
const {Project}=require('../dist/models/Project.model');
const {Task}=require('../dist/models/Task.model');
const {TaskWorkSession}=require('../dist/models/TaskWorkSession.model');
const {AttendanceSession}=require('../dist/models/Attendance.model');
const {WorkStateLock}=require('../dist/models/WorkStateLock.model');
const {taskWorkSessionRepository}=require('../dist/repositories/TaskWorkSessionRepository');
const {dateInTimeZone}=require('../dist/services/attendance.service');
const id=()=>new mongoose.Types.ObjectId(),str=x=>String(x._id??x);
let cases=0;
async function check(name,fn){await fn();console.log('PASS:',name);cases++;}
(async()=>{
const repl=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'}});
let server;
try{
 await mongoose.connect(repl.getUri('ems_phase3_disposable'));
 await Promise.all([Employee,Role,Permission,Branch,Project,Task,TaskWorkSession,AttendanceSession,WorkStateLock].map(m=>m.init()));
 server=createApp().listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port+'/api/v1';
 async function request(e,method,path,body){
  const token=signAccessToken({sub:str(e),isAdmin:e.isAdmin,sessionVersion:e.sessionVersion??0});
  const res=await fetch(base+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
  return {status:res.status,body:await res.json()};
 }
 const must=(r,status=200)=>assert.equal(r.status,status,JSON.stringify(r.body));
 const permissionKeys=['tasks:view_assigned','tasks:approve','tasks:reject'];
 const ps=[];for(const key of permissionKeys){const [module,action]=key.split(':');ps.push(await Permission.create({module,action,key}));}
 const adminRole=await Role.create({name:'Admin',permissions:[],isSystemRole:true});
 const staffRole=await Role.create({name:'Staff',permissions:[ps[0]._id]});
 const reviewerRole=await Role.create({name:'Reviewer',permissions:ps.map(p=>p._id)});
 const branch=await Branch.create({name:'Oman test branch',timezone:'Asia/Muscat',workingDays:[],workingStartTime:'09:00',workingEndTime:'17:00'});
 let i=0;
 const employee=(role=staffRole,extra={})=>Employee.create({firstName:'Test'+(++i),dateOfBirth:'1990-01-01',phone:'1234567890',email:'test'+i+'@example.test',address:'Test address',joiningDate:'2025-01-01',role:role._id,branch:branch._id,passwordHash:'TestPassword!123',...extra});
 const reviewer=await employee(reviewerRole),admin=await employee(adminRole,{isAdmin:true});
 const a=await employee(staffRole,{teamLead:reviewer._id}),b=await employee(staffRole,{teamLead:reviewer._id});
 const project=await Project.create({name:'Shared project',clientCompany:id(),teamMembers:[a._id,b._id],projectManager:reviewer._id,createdBy:admin._id});
 const task=(assignees=[a._id,b._id],status='to_do')=>Task.create({title:'Test task '+id(),project:project._id,assignees,status,createdBy:admin._id});
 const t1=await task(),t2=await task();
 const timer=(e,t,action)=>request(e,'POST','/tasks/'+str(t)+'/timer/'+action);
 const running=e=>TaskWorkSession.find({employee:e._id,endTime:null});
 const attendance=e=>AttendanceSession.find({employee:e._id,checkOutTime:null});
 const checkin=e=>request(e,'POST','/attendance/check-in'),checkout=e=>request(e,'POST','/attendance/check-out');
 await check('Concurrent check-ins create exactly one open attendance record',async()=>{
  const results=await Promise.all([checkin(a),checkin(a)]);
  assert.equal(results.filter(r=>r.status===201).length,1,JSON.stringify(results));assert.equal(results.filter(r=>r.status===409).length,1);assert.equal((await attendance(a)).length,1);
 });
 await check('Parallel timer starts for different tasks cannot create two running sessions',async()=>{
  const results=await Promise.all([timer(a,t1,'start'),timer(a,t2,'start')]);assert.equal(results.filter(r=>r.status===200).length,1,JSON.stringify(results));assert.equal(results.filter(r=>r.status===409).length,1);assert.equal((await running(a)).length,1);
 });
 await check('Stale Pause A cannot pause current Task B',async()=>{
  const old=(await running(a))[0].task.toString();const other=old===str(t1)?t2:t1;
  must(await request(a,'POST','/tasks/'+old+'/timer/pause'));must(await timer(a,other,'start'));
  must(await request(a,'POST','/tasks/'+old+'/timer/pause'),409);assert.equal(str((await running(a))[0].task),str(other));
 });
 await check('Logout does not pause a running timer',async()=>{
  const before=(await running(a))[0]._id;must(await request(a,'POST','/auth/logout'));assert.equal(str((await running(a))[0]),str(before));
 });
 await check('Concurrent break starts pause timer once and prevent starting another during break',async()=>{
  const results=await Promise.all([request(a,'POST','/attendance/break/start'),request(a,'POST','/attendance/break/start')]);
  assert.equal(results.filter(r=>r.status===200).length,1,JSON.stringify(results));assert.equal(results.filter(r=>r.status===409).length,1);
  assert.equal((await running(a)).length,0);const row=(await attendance(a))[0];assert.equal(row.breaks.filter(x=>!x.breakEnd).length,1);
  const closed=await TaskWorkSession.findOne({employee:a._id,endReason:'break_start'});assert.equal(+closed.endTime,+row.breaks[0].breakStart);
  must(await timer(a,t1,'start'),409);
  const ends=await Promise.all([request(a,'POST','/attendance/break/end'),request(a,'POST','/attendance/break/end')]);assert.equal(ends.filter(r=>r.status===200).length,1);assert.equal((await running(a)).length,0);
 });
 await check('Checkout stops the timer and closes attendance at the same instant',async()=>{
  must(await timer(a,t1,'start'));must(await checkout(a));assert.equal((await attendance(a)).length,0);assert.equal((await running(a)).length,0);
  const row=await AttendanceSession.findOne({employee:a._id}).sort({checkOutTime:-1});const closed=await TaskWorkSession.findOne({employee:a._id,endReason:'checkout'});assert.equal(+row.checkOutTime,+closed.endTime);
  // Multiple completed check-in/out sessions on one day remain allowed.
  must(await checkin(a),201);
 });
 await check('Admin completion stops timers of every assignee, not just the actor',async()=>{
  const shared=await task();must(await timer(a,shared,'start'));must(await timer(b,shared,'start'));
  must(await request(admin,'PATCH','/tasks/'+str(shared)+'/status',{status:'completed'}));assert.equal(await TaskWorkSession.countDocuments({task:shared._id,endTime:null}),0);
  const records=await TaskWorkSession.find({task:shared._id});assert.equal(records.length,2);assert.equal(+records[0].endTime,+records[1].endTime);
  assert.equal((await Task.findById(shared._id)).status,'completed');
 });
 await check('Starting a task and completing it concurrently cannot leave a running timer',async()=>{
  const t=await task([b._id]);const result=await Promise.all([timer(b,t,'start'),request(admin,'PATCH','/tasks/'+str(t)+'/status',{status:'completed'})]);
  must(result[1]);assert.ok([200,409].includes(result[0].status),JSON.stringify(result));assert.equal(await TaskWorkSession.countDocuments({task:t._id,endTime:null}),0);
 });
 await check('Submission and approval close task timers, pending tasks cannot be started',async()=>{
  const shared=await task();must(await timer(a,shared,'start'));must(await timer(b,shared,'start'));
  must(await request(a,'PATCH','/tasks/'+str(shared)+'/status',{status:'completed'}));assert.equal((await Task.findById(shared._id)).status,'pending_approval');
  assert.equal(await TaskWorkSession.countDocuments({task:shared._id,endTime:null}),0);must(await timer(b,shared,'start'),409);
  must(await request(reviewer,'PATCH','/tasks/'+str(shared)+'/approval',{decision:'approve'}));assert.equal((await Task.findById(shared._id)).status,'completed');
 });
 await check('Cancellation, hold, unassignment and deletion close relevant timers',async()=>{
  const t=await task();must(await timer(a,t,'start'));must(await timer(b,t,'start'));
  must(await request(admin,'PUT','/tasks/'+str(t),{assignees:[str(b)]}));assert.equal((await running(a)).length,0);assert.equal((await running(b)).length,1);
  must(await request(admin,'PATCH','/tasks/'+str(t)+'/status',{status:'on_hold'}));assert.equal((await running(b)).length,0);
  must(await timer(b,t,'start'));must(await request(admin,'PATCH','/tasks/'+str(t)+'/status',{status:'cancelled'}));assert.equal((await running(b)).length,0);
  const another=await task([b._id]);must(await timer(b,another,'start'));must(await request(admin,'DELETE','/tasks/'+str(another)));assert.equal((await running(b)).length,0);
 });
 // Branch-local yesterday (Oman is UTC+4). Use real prior dates, not a live database.
 const today=dateInTimeZone(new Date(),'Asia/Muscat');
 const previous=new Date(today+'T00:00:00Z');previous.setUTCDate(previous.getUTCDate()-1);const yesterday=previous.toISOString().slice(0,10);
 const at=(d,h)=>new Date(d+'T'+h+':00:00Z');
 await check('Forgotten checkout closes prior attendance and timer at configured branch cutoff',async()=>{
  const e=await employee(),t=await task([e._id],'in_progress');
  const row=await AttendanceSession.create({employee:e._id,workDate:yesterday,checkInTime:at(yesterday,'05'),breaks:[{breakStart:at(yesterday,'08')}]});
  const ws=await TaskWorkSession.create({employee:e._id,task:t._id,startTime:at(yesterday,'06')});
  const r=await request(e,'GET','/tasks/timer/current');must(r);assert.equal(r.body.data,null);
  const saved=await AttendanceSession.findById(row._id),closed=await TaskWorkSession.findById(ws._id);
  assert.equal(+saved.checkOutTime,+at(yesterday,'13'));assert.equal(+closed.endTime,+at(yesterday,'13'));assert.equal(closed.endReason,'stale_checkout');assert.equal(+saved.breaks[0].breakEnd,+saved.checkOutTime);
 });
 await check('Prior-day stale repair does not end an unrelated timer started today',async()=>{
  const e=await employee(),t=await task([e._id],'in_progress');
  await AttendanceSession.create({employee:e._id,workDate:yesterday,checkInTime:at(yesterday,'05')});
  const ws=await TaskWorkSession.create({employee:e._id,task:t._id,startTime:new Date()});
  must(await request(e,'GET','/attendance/me/today'));assert.equal((await TaskWorkSession.findById(ws._id)).endTime,null);
 });
 await check('Partial attendance corrections validate merged times, breaks, dates and overlap',async()=>{
  const e=await employee();
  const row=await AttendanceSession.create({employee:e._id,workDate:yesterday,checkInTime:at(yesterday,'05'),checkOutTime:at(yesterday,'09'),breaks:[{breakStart:at(yesterday,'07'),breakEnd:at(yesterday,'08')}]});
  await AttendanceSession.create({employee:e._id,workDate:yesterday,checkInTime:at(yesterday,'10'),checkOutTime:at(yesterday,'12')});
  const correct=body=>request(admin,'PATCH','/attendance/'+str(row)+'/correct',{...body,correctionReason:'Test correction reason'});
  must(await correct({checkInTime:at(yesterday,'11')}),400);
  must(await correct({checkOutTime:at(yesterday,'07')}),400);
  must(await correct({checkOutTime:at(yesterday,'11')}),409);
  must(await correct({checkInTime:new Date(Date.now()+3600000)}),400);
  must(await correct({checkInTime:at(yesterday,'04')}));assert.equal(+(await AttendanceSession.findById(row._id)).checkInTime,+at(yesterday,'04'));
 });
 await check('Concurrent manual entries cannot overlap each other',async()=>{
  const t=await task([a._id]);const payload={taskId:str(t),employeeId:str(a),startTime:at(yesterday,'03'),endTime:at(yesterday,'04'),reason:'Manual test entry'};
  const responses=await Promise.all([request(admin,'POST','/work-time/manual',payload),request(admin,'POST','/work-time/manual',payload)]);
  assert.equal(responses.filter(x=>x.status===201).length,1,JSON.stringify(responses));assert.equal(responses.filter(x=>x.status===409).length,1);
 });
 await check('Checkout rollback does not leave attendance closed when task closure fails',async()=>{
  const t=await task([a._id]);must(await timer(a,t,'start'));const original=taskWorkSessionRepository.closeRunningForEmployee;
  try{taskWorkSessionRepository.closeRunningForEmployee=async(...args)=>{await original.apply(taskWorkSessionRepository,args);throw new Error('Intentional Phase 3 rollback test')};must(await checkout(a),500);}
  finally{taskWorkSessionRepository.closeRunningForEmployee=original;}
  assert.equal((await attendance(a)).length,1);assert.equal((await running(a)).length,1);must(await checkout(a));
 });
 await check('Database partial unique indexes reject direct duplicate active sessions',async()=>{
  const e=await employee(),t=await task([e._id]);
  await AttendanceSession.create({employee:e._id,workDate:today,checkInTime:new Date()});
  await assert.rejects(()=>AttendanceSession.create({employee:e._id,workDate:today,checkInTime:new Date()}),e=>e.code===11000);
  await TaskWorkSession.create({employee:e._id,task:t._id,startTime:new Date()});
  await assert.rejects(()=>TaskWorkSession.create({employee:e._id,task:t._id,startTime:new Date()}),e=>e.code===11000);
 });
 console.log('All '+cases+' Phase 3 API/database regression cases passed.');
}finally{if(server)await new Promise(resolve=>server.close(resolve));await mongoose.disconnect();await repl.stop();}
})().catch(e=>{console.error(e);process.exitCode=1});
