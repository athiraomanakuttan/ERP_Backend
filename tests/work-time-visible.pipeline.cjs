// Execute the actual repository aggregation on synthetic data using Mingo's
// in-memory MongoDB-style query engine. This is not a real MongoDB server test.
// Install mingo on a review machine or set EMS_MINGO_MODULE.
const assert=require('node:assert/strict');
const { Types }=require('mongoose');
const { Aggregator }=require(process.env.EMS_MINGO_MODULE||'mingo');
const { TaskWorkSession }=require('../dist/models/TaskWorkSession.model');
const { Task }=require('../dist/models/Task.model');
const { TaskWorkSessionRepository }=require('../dist/repositories/TaskWorkSessionRepository');
const id=()=>new Types.ObjectId();
const p=id(),t=id(),completed=id(),deletedTask=id(),missingTask=id();
const e=id(),inactive=id(),deletedEmployee=id(),missingEmployee=id();
const collections={
 tasks:[{_id:t,title:'Current task',project:p,isDeleted:false},{_id:completed,title:'Completed task',project:p,isDeleted:false,status:'completed'},{_id:deletedTask,title:'Deleted task',project:p,isDeleted:true}],
 employees:[{_id:e,firstName:'Current Employee',email:'valid@example.test',isDeleted:false,passwordHash:'fake-secret'},{_id:inactive,firstName:'Inactive',isDeleted:false,status:'inactive'},{_id:deletedEmployee,firstName:'Deleted employee',isDeleted:true}],
 projects:[{_id:p,name:'Current project'}],
};
const base=new Date('2026-12-20T08:00:00Z');
const row=(task,employee,minute,seconds,entryType='automatic',createdBy)=>({_id:id(),task,employee,startTime:new Date(+base+minute*60000),endTime:seconds===null?null:new Date(+base+minute*60000+seconds*1000),durationSeconds:seconds,entryType,...(createdBy?{createdBy}:{})});
const current=row(t,e,1,null);
const orphans=[row(deletedTask,e,5,125),row(missingTask,e,6,75),row(t,deletedEmployee,7,200),row(t,missingEmployee,8,250)];
let sessions=[current,...orphans];
TaskWorkSession.aggregate=async pipeline=>new Aggregator(pipeline,{collectionResolver:name=>collections[name]}).run(sessions);
Task.find=(q)=>({distinct:async()=>collections.tasks.filter(task=>String(task.project)===String(q.project)&&task.isDeleted!==true).map(task=>task._id)});
const repo=new TaskWorkSessionRepository();
(async()=>{
 const single=await repo.listDetailed({}, {page:1,limit:1});
 assert.deepEqual(single.items.map(x=>String(x._id)),[String(current._id)]);
 assert.equal(single.total,1);assert.equal(single.summary.sessionCount,1);assert.equal(single.summary.runningSessions,1);assert.equal(single.summary.totalSeconds,0);assert.equal(single.totalPages,1);
 assert.equal(single.items[0].task.title,'Current task');assert.equal(single.items[0].task.project.name,'Current project');assert.equal(single.items[0].employee.passwordHash,undefined);
 console.log('PASS screenshot-style scenario: only the one valid running session is visible and counted');
 const done=row(completed,inactive,2,90,'manual',deletedEmployee);
 sessions=[...sessions,done];
 const mixed=await repo.listDetailed({}, {page:1,limit:1});
 assert.equal(mixed.total,2);assert.equal(mixed.totalPages,2);assert.equal(mixed.summary.totalSeconds,90);assert.equal(mixed.summary.runningSessions,1);assert.equal(mixed.summary.manualSessions,1);assert.equal(mixed.items[0].createdBy.firstName,'Deleted employee');
 const second=await repo.listDetailed({}, {page:2,limit:1});
 assert.deepEqual(second.items.map(x=>String(x._id)),[String(current._id)]);
 assert.equal(second.total,2);
 console.log('PASS valid completed tasks/inactive employees are preserved; pagination and all summary counts agree');
 const scoped=await repo.listDetailed({project:String(p),allowedEmployeeIds:[String(e)],allowedTaskIds:[String(t),String(completed)]},{});
 assert.equal(scoped.total,1);
 for(const filters of [{employee:String(deletedEmployee)},{task:String(deletedTask)},{task:String(missingTask)},{employee:String(missingEmployee)},{allowedTaskIds:[]}]){
  const zero=await repo.listDetailed(filters,{});assert.deepEqual(zero.items,[]);assert.equal(zero.total,0);assert.equal(zero.summary.totalSeconds,0);assert.equal(zero.summary.sessionCount,0);
 }
 assert.equal(sessions.length,6);
 console.log('PASS scoped/direct filters exclude removed references and original stored sessions remain untouched');
})().catch(e=>{console.error(e);process.exitCode=1});
