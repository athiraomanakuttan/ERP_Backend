// No live database. Exercise calendar logic, recipient scope, query selection and
// notification repository write contract with isolated mocks.
const assert=require('node:assert/strict');
const {Employee}=require('../dist/models/Employee.model');
const {LeaveRequest}=require('../dist/models/Leave.model');
const {Notification}=require('../dist/models/Notification.model');
const {notificationRepository}=require('../dist/repositories/NotificationRepository');
const {addCalendarDays,employeeCalendarDays,buildUpcomingLeaveEntries,listUpcomingLeave,reminderRecipients,runUpcomingLeaveReminders}=require('../dist/services/upcomingLeave.service');
const now=new Date('2026-12-31T20:30:00Z'); // Jan 1 in Oman; Dec 31 in California.
const person=(id,extra={})=>({_id:id,firstName:id,status:'active',isDeleted:false,isAdmin:false,branch:{name:'Oman',timezone:'Asia/Muscat'},...extra});
const admin=person('admin',{isAdmin:true}),admin2=person('admin2',{isAdmin:true});
const manager=person('manager'),other=person('other'),staff=person('staff',{reportingManager:'manager'});
const west=person('west',{branch:{name:'California',timezone:'America/Los_Angeles'},reportingManager:'admin'});
const inactive=person('inactive',{status:'inactive',reportingManager:'manager'});
const removed=person('removed',{isDeleted:true,reportingManager:'manager'});
const people=[admin,admin2,manager,other,staff,west,inactive,removed];
const request=(employee,from,to=from,status='approved',isDeleted=false)=>({employee,startDate:new Date(from),endDate:new Date(to),status,isDeleted,reason:'Private reason',decisionNote:'Private note'});
const requests=[
 request('staff','2026-12-31','2027-01-03'),request('staff','2027-01-02'),
 request('west','2027-01-01'),request('west','2027-01-02','2027-01-02','pending'),
 request('other','2027-01-02','2027-01-02','rejected'),request('other','2027-01-02','2027-01-02','cancelled'),
 request('other','2027-01-02','2027-01-02','approved',true),
 request('inactive','2027-01-02'),request('removed','2027-01-02'),
];
let count=0;
async function check(name,fn){await fn();console.log('PASS:',name);count++;}
const original={employee:Employee.find,leave:LeaveRequest.find,notify:notificationRepository.createLeaveReminderOnce,update:Notification.updateOne,exists:Notification.exists};
let leaveFilters=[],employeeFilters=[];
function installMocks(){
 Employee.find=filter=>{employeeFilters.push(filter);return {select(){return this},populate(){return this},lean:async()=>people.filter(p=>p.status===filter.status&&p.isDeleted!==true&&(!filter.reportingManager||p.reportingManager===filter.reportingManager)&&(!filter.isAdmin||!p.isAdmin)&&(!filter._id||p._id!==filter._id.$ne))}};
 LeaveRequest.find=filter=>{leaveFilters.push(filter);return {select(){return this},lean:async()=>requests.filter(r=>filter.employee.$in.includes(r.employee)&&r.status===filter.status&&!r.isDeleted&&r.startDate<=filter.startDate.$lte&&r.endDate>=filter.endDate.$gte)}};
}
(async()=>{
 try{
  await check('Calendar dates roll across year and use the employee branch timezone',async()=>{
   assert.equal(addCalendarDays('2026-12-31',1),'2027-01-01');
   assert.deepEqual(employeeCalendarDays(staff,now),['2027-01-02','2027-01-03']);
   assert.deepEqual(employeeCalendarDays(west,now),['2027-01-01','2027-01-02']);
   assert.deepEqual(employeeCalendarDays(person('invalid',{branch:{timezone:'Not/AZone'}}),now),['2027-01-01','2027-01-02']);
   assert.equal(addCalendarDays('2028-02-28',1),'2028-02-29');
  });
  await check('Inclusive multi-day leave is listed once per employee per calendar day',async()=>{
   const rows=buildUpcomingLeaveEntries([staff,west],requests.filter(r=>r.status==='approved'&&!r.isDeleted),now);
   assert.deepEqual(rows.map(r=>[r.employeeId,r.date,r.dayOffset]),[['west','2027-01-01',1],['staff','2027-01-02',1],['staff','2027-01-03',2]]);
   assert.ok(rows.every(r=>!('reason'in r)&&!('decisionNote'in r)));
  });
  installMocks();
  await check('Admin sees approved active employees across branches, never rejected/pending/deleted',async()=>{
   const rows=await listUpcomingLeave({id:'admin',isAdmin:true},now);
   assert.deepEqual(rows.map(r=>r.employeeId),['west','staff','staff']);
   assert.equal(leaveFilters.at(-1).status,'approved');assert.equal(employeeFilters.at(-1).status,'active');
  });
  await check('Reporting manager sees only direct reports; ordinary employee sees no names',async()=>{
   const rows=await listUpcomingLeave({id:'manager',isAdmin:false},now);
   assert.deepEqual(rows.map(r=>r.employeeId),['staff','staff']);
   assert.equal(employeeFilters.at(-1).reportingManager,'manager');
   assert.deepEqual(await listUpcomingLeave({id:'other',isAdmin:false},now),[]);
  });
  await check('Recipients include all active admins plus direct manager, no duplicate admin-manager or self',async()=>{
   const active=people.filter(p=>p.status==='active'&&!p.isDeleted);
   assert.deepEqual(reminderRecipients(staff,active),['admin','admin2','manager']);
   assert.deepEqual(reminderRecipients(west,active),['admin','admin2']);
   assert.deepEqual(reminderRecipients(person('self',{reportingManager:'self'}),[...active,person('self')]),['admin','admin2']);
   assert.deepEqual(reminderRecipients(person('absent',{reportingManager:'inactive'}),active),['admin','admin2']);
  });
  await check('Worker alerts tomorrow only, deduplicates overlaps and does not include private leave details',async()=>{
   const unique=new Map();
   notificationRepository.createLeaveReminderOnce=async payload=>{
    const key=[payload.recipient,payload.employeeId,payload.date].join('|');
    if(unique.has(key))return false;unique.set(key,payload);return true;
   };
   assert.equal(await runUpcomingLeaveReminders(now),5);
   assert.equal(await runUpcomingLeaveReminders(now),0);
   assert.equal(unique.size,5);
   assert.ok([...unique.values()].every(p=>!p.message.includes('Private')&&p.title==='Upcoming leave'));
   assert.equal([...unique.values()].filter(p=>p.employeeId==='staff').length,3);
   assert.equal([...unique.values()].filter(p=>p.employeeId==='west').length,2);
   // Late approval after an earlier scan is picked up on the same day.
   requests.push(request('other','2027-01-02'));
   assert.equal(await runUpcomingLeaveReminders(now),2);
  });
  await check('Atomic reminder write uses unique key and set-on-insert; duplicate worker races are harmless',async()=>{
   notificationRepository.createLeaveReminderOnce=original.notify;
   let seen;
   Notification.updateOne=async(...args)=>{seen=args;return{upsertedCount:1}};
   const payload={recipient:'admin',employeeId:'staff',date:'2027-01-02',title:'Upcoming leave',message:'Test staff on leave'};
   assert.equal(await notificationRepository.createLeaveReminderOnce(payload),true);
   assert.deepEqual(seen[0],{reminderKey:'leave:admin:staff:2027-01-02'});
   assert.equal(seen[1].$setOnInsert.isRead,false);assert.equal(seen[1].$set,undefined);
   assert.equal(seen[2].upsert,true);assert.equal(seen[2].timestamps,false);
   assert.ok(Notification.schema.indexes().some(([keys,opts])=>keys.reminderKey===1&&opts.unique&&opts.partialFilterExpression));
   Notification.updateOne=async()=>{throw Object.assign(new Error('duplicate'),{code:11000})};
   Notification.exists=async()=>({_id:'exists'});
   assert.equal(await notificationRepository.createLeaveReminderOnce(payload),false);
   Notification.exists=async()=>null;
   await assert.rejects(notificationRepository.createLeaveReminderOnce(payload),/duplicate/);
  });
  console.log('All '+count+' upcoming leave isolated checks passed.');
 }finally{Employee.find=original.employee;LeaveRequest.find=original.leave;notificationRepository.createLeaveReminderOnce=original.notify;Notification.updateOne=original.update;Notification.exists=original.exists;}
})().catch(e=>{console.error(e);process.exitCode=1});
