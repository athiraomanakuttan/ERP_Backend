// Disposable MongoDB replica-set + actual HTTP API. No configured EMS DB access.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {once}=require('node:events');
process.env.NODE_ENV='test';process.env.API_PREFIX='/api/v1';process.env.BCRYPT_SALT_ROUNDS='4';
process.env.JWT_SECRET=crypto.randomBytes(32).toString('hex');
process.env.JWT_REFRESH_SECRET=crypto.randomBytes(32).toString('hex');
const mongoose=require('mongoose');
const {MongoMemoryReplSet}=require(process.env.EMS_MONGO_MEMORY_MODULE||'mongodb-memory-server');
const {createApp}=require('../dist/app');
const {signAccessToken}=require('../dist/utils/jwt');
const {Employee}=require('../dist/models/Employee.model');
const {Role}=require('../dist/models/Role.model');
const {Branch}=require('../dist/models/Branch.model');
const {LeaveRequest,LeaveType}=require('../dist/models/Leave.model');
const {Notification}=require('../dist/models/Notification.model');
const {notificationRepository}=require('../dist/repositories/NotificationRepository');
const {addCalendarDays,employeeCalendarDays,runUpcomingLeaveReminders}=require('../dist/services/upcomingLeave.service');
const str=x=>String(x._id??x);let passed=0;
async function check(name,fn){await fn();console.log('PASS:',name);passed++;}
(async()=>{
 const repl=await MongoMemoryReplSet.create({replSet:{count:1,storageEngine:'wiredTiger'}});
 let server;
 try{
  await mongoose.connect(repl.getUri('ems_upcoming_leave_disposable'));
  await Promise.all([Employee,Role,Branch,LeaveRequest,LeaveType,Notification].map(m=>m.init()));
  await notificationRepository.ensureLeaveReminderIndex();
  server=createApp().listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port+'/api/v1';
  const roles=await Role.create([{name:'Admin',permissions:[],isSystemRole:true},{name:'Staff',permissions:[]}]);
  const branch=await Branch.create({name:'Oman test',timezone:'Asia/Muscat',workingDays:[],workingStartTime:'09:00',workingEndTime:'17:00'});
  const employee=(name,extra={})=>Employee.create({firstName:name,lastName:'Test',dateOfBirth:'1990-01-01',phone:'1234567890',email:name.toLowerCase()+'@example.test',address:'Test address',joiningDate:'2025-01-01',role:extra.isAdmin?roles[0]._id:roles[1]._id,branch:branch._id,passwordHash:'TestPassword!123',...extra});
  const admin=await employee('Admin',{isAdmin:true}),admin2=await employee('Admin2',{isAdmin:true});
  const manager=await employee('Manager'),unrelated=await employee('Unrelated');
  const staff=await employee('Staff',{reportingManager:manager._id});
  const other=await employee('Other',{reportingManager:admin._id});
  const inactive=await employee('Inactive',{status:'inactive',reportingManager:manager._id});
  const deleted=await employee('Deleted',{isDeleted:true,reportingManager:manager._id});
  const later=await employee('Later',{reportingManager:manager._id});
  const type=await LeaveType.create({name:'Private category',defaultDaysPerYear:30});
  const now=new Date(),[tomorrow,dayAfter]=employeeCalendarDays({branch:{timezone:branch.timezone}},now);
  const today=addCalendarDays(tomorrow,-1);
  const leave=(e,start,end=start,status='approved',extra={})=>LeaveRequest.create({employee:e._id,leaveType:type._id,startDate:start,endDate:end,status,reason:'Private reason',decisionNote:'Private note',...extra});
  await leave(staff,today,dayAfter);
  await leave(staff,tomorrow); // legacy overlap: still one row and one reminder/day.
  await leave(other,tomorrow);
  await leave(inactive,tomorrow);await leave(deleted,tomorrow);
  await leave(unrelated,tomorrow,tomorrow,'rejected');await leave(unrelated,tomorrow,tomorrow,'cancelled');
  await leave(unrelated,tomorrow,tomorrow,'approved',{isDeleted:true});
  const pending=await leave(later,tomorrow,tomorrow,'pending');
  // A leave on the second day appears on the dashboard but does not alert yet.
  await leave(unrelated,dayAfter);
  async function get(e,url='/dashboard/upcoming-leave'){
   const headers=e?{Authorization:'Bearer '+signAccessToken({sub:str(e),isAdmin:e.isAdmin,sessionVersion:e.sessionVersion??0})}:{};
   const res=await fetch(base+url,{headers});return{status:res.status,body:await res.json()};
  }
  let rows;
  await check('Upcoming leave dashboard requires authentication and returns approved active employee-day pairs only',async()=>{
   assert.equal((await get(null)).status,401);
   const response=await get(admin);assert.equal(response.status,200,JSON.stringify(response));rows=response.body.data;
   assert.deepEqual(rows.map(r=>[r.employeeName,r.dayOffset]),[['Other Test',1],['Staff Test',1],['Staff Test',2],['Unrelated Test',2]]);
   assert.ok(rows.every(r=>r.date===tomorrow||r.date===dayAfter));assert.ok(rows.every(r=>!('reason'in r)&&!('leaveType'in r)&&!('decisionNote'in r)&&!('email'in r)));
  });
  await check('Non-admin direct manager receives only direct reports; ordinary employees get an empty list',async()=>{
   const response=await get(manager);assert.equal(response.status,200);
   assert.deepEqual(response.body.data.map(r=>[r.employeeName,r.dayOffset]),[['Staff Test',1],['Staff Test',2]]);
   assert.deepEqual((await get(staff)).body.data,[]);assert.deepEqual((await get(unrelated)).body.data,[]);
  });
  await check('Concurrent scans insert one reminder per employee-date-recipient, only for tomorrow',async()=>{
   const results=await Promise.all([runUpcomingLeaveReminders(now),runUpcomingLeaveReminders(now),runUpcomingLeaveReminders(now)]);
   assert.equal(results.reduce((a,b)=>a+b,0),5);
   const ns=await Notification.find({type:'leave_upcoming'}).select('+reminderKey');
   assert.equal(ns.length,5);assert.equal(new Set(ns.map(n=>n.reminderKey)).size,5);
   assert.ok(ns.every(n=>n.reminderKey.endsWith(tomorrow)&&!n.message.includes('Private')));
   assert.equal(ns.filter(n=>str(n.recipient)===str(manager)).length,1);
   assert.equal(ns.filter(n=>str(n.recipient)===str(admin)).length,2);assert.equal(ns.filter(n=>str(n.recipient)===str(admin2)).length,2);
   assert.equal(ns.filter(n=>str(n.recipient)===str(staff)).length,0);
  });
  await check('Repeat scan does not recreate/read-reset existing reminders; bell API scopes to recipient',async()=>{
   const one=await Notification.findOne({type:'leave_upcoming',recipient:manager._id});
   await notificationRepository.markRead(str(one),str(manager));
   assert.equal(await runUpcomingLeaveReminders(now),0);
   assert.equal((await Notification.findById(one._id)).isRead,true);
   assert.deepEqual((await get(manager,'/notifications?unread=true')).body.data,[]);
   const adminNotifications=(await get(admin,'/notifications?unread=true')).body.data;
   assert.equal(adminNotifications.length,2);assert.ok(adminNotifications.every(n=>n.type==='leave_upcoming'&&!('reminderKey'in n)));
  });
  await check('Late approval creates a new reminder at next scan and updates dashboard',async()=>{
   await LeaveRequest.updateOne({_id:pending._id},{$set:{status:'approved'}});
   assert.equal(await runUpcomingLeaveReminders(now),3);assert.equal(await runUpcomingLeaveReminders(now),0);
   assert.ok((await get(manager)).body.data.some(r=>r.employeeName==='Later Test'));
  });
  await check('Multi-day leave creates exactly one new reminder for the next calendar day',async()=>{
   const next=new Date(now.getTime()+86400000);
   await runUpcomingLeaveReminders(next);
   const ns=await Notification.find({type:'leave_upcoming'}).select('+reminderKey');
   assert.equal(ns.filter(n=>n.reminderKey.includes(':'+str(staff)+':'+dayAfter)).length,3);
   assert.equal(ns.filter(n=>n.reminderKey.includes(':'+str(staff)+':'+tomorrow)).length,3);
   assert.equal(await runUpcomingLeaveReminders(next),0);
  });
  console.log('All '+passed+' upcoming leave API/database cases passed.');
 }finally{if(server)await new Promise(resolve=>server.close(resolve));await mongoose.disconnect();await repl.stop();}
})().catch(e=>{console.error(e);process.exitCode=1});
