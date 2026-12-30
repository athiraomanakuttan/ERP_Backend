// Real MongoDB regression: always use a disposable in-memory instance.
// Never connect to the application's configured/production database.
// Install mongodb-memory-server on the review machine or set EMS_MONGO_MEMORY_MODULE.
const assert=require('node:assert/strict');
const mongoose=require('mongoose');
const { MongoMemoryServer }=require(process.env.EMS_MONGO_MEMORY_MODULE||'mongodb-memory-server');
const { WorkTimeService }=require('../dist/services/workTime.service');
const { TaskWorkSession }=require('../dist/models/TaskWorkSession.model');
const { Task }=require('../dist/models/Task.model');
const { Employee }=require('../dist/models/Employee.model');
const { Project }=require('../dist/models/Project.model');
const id=()=>new mongoose.Types.ObjectId();
const str=x=>String(x._id??x);
const admin={id:String(id()),isAdmin:true,permissionKeys:[]};
const service=new WorkTimeService();
(async()=>{
 const mongo=await MongoMemoryServer.create();
 try{
  await mongoose.connect(mongo.getUri('ems_work_time_disposable'));
  const p=id(),validTask=id(),completedTask=id(),removedTask=id(),missingTask=id();
  const employee=id(),inactive=id(),removedEmployee=id(),missingEmployee=id();
  await Project.collection.insertOne({_id:p,name:'Test project',isDeleted:false});
  await Task.collection.insertMany([
   {_id:validTask,title:'My valid task',project:p,isDeleted:false,status:'in_progress'},
   {_id:completedTask,title:'Completed task',project:p,isDeleted:false,status:'completed'},
   {_id:removedTask,title:'Old soft-deleted task',project:p,isDeleted:true}
  ]);
  await Employee.collection.insertMany([
   {_id:employee,firstName:'Employee',email:'employee@example.test',isDeleted:false,status:'active',passwordHash:'fake-private-field'},
   {_id:inactive,firstName:'Inactive employee',email:'inactive@example.test',isDeleted:false,status:'inactive'},
   {_id:removedEmployee,firstName:'Deleted employee',email:'removed@example.test',isDeleted:true}
  ]);
  const start=new Date('2026-12-20T09:00:00Z');
  const session=(task,employee,minute,seconds,entryType='automatic',createdBy)=>({
   _id:id(),task,employee,startTime:new Date(+start+minute*60000),
   endTime:seconds===null?null:new Date(+start+minute*60000+seconds*1000),
   durationSeconds:seconds,entryType,...(createdBy?{createdBy}:{})
  });
  // Latest rows are deliberately invalid to catch filtering after pagination.
  const running=session(validTask,employee,9,null);
  const manual=session(completedTask,inactive,8,120,'manual',removedEmployee);
  const valid=session(completedTask,employee,7,60);
  const orphan=session(missingTask,employee,20,1000);
  const deleted=session(removedTask,employee,19,1000);
  const employeeDeleted=session(validTask,removedEmployee,18,1000);
  const employeeMissing=session(validTask,missingEmployee,17,1000);
  const both=session(missingTask,missingEmployee,16,1000);
  await TaskWorkSession.collection.insertMany([running,manual,valid,orphan,deleted,employeeDeleted,employeeMissing,both]);
  const all=await service.list(admin,{}, {page:1,limit:2});
  assert.deepEqual(all.items.map(str),[str(running),str(manual)]);
  assert.equal(all.total,3);assert.equal(all.totalPages,2);
  assert.deepEqual({...all.summary,_id:undefined},{_id:undefined,totalSeconds:180,manualSessions:1,runningSessions:1,sessionCount:3});
  assert.equal(all.items[0].task.title,'My valid task');
  assert.equal(all.items[0].task.project.name,'Test project');
  assert.equal(all.items[0].employee.passwordHash,undefined);
  assert.equal(all.items[1].createdBy.firstName,'Deleted employee'); // historical recorder does not make a valid session invalid
  const next=await service.list(admin,{}, {page:2,limit:2});
  assert.deepEqual(next.items.map(str),[str(valid)]);assert.equal(next.total,3);
  console.log('PASS mixed records: valid completed/inactive/running sessions retained; invalid task/employee sessions absent from page and totals');
  for(const filters of [{task:String(missingTask)},{task:String(removedTask)},{employee:String(removedEmployee)},{employee:String(missingEmployee)}]){
   const result=await service.list(admin,filters,{});
   assert.equal(result.total,0);assert.deepEqual(result.items,[]);
   assert.equal(result.summary.totalSeconds,0);assert.equal(result.summary.sessionCount,0);
  }
  const mine=await service.listForEmployee(String(employee),{},{});
  assert.equal(mine.total,2);assert.deepEqual(mine.items.map(str),[str(running),str(valid)]);
  const filtered=await service.list(admin,{project:String(p),entryType:'manual'},{});
  assert.equal(filtered.total,1);assert.equal(filtered.summary.totalSeconds,120);
  const runningOnly=await service.list(admin,{running:true},{});
  assert.equal(runningOnly.total,1);assert.equal(runningOnly.summary.runningSessions,1);
  console.log('PASS direct filters and personal history exclude deleted or missing entities');
  assert.equal(await TaskWorkSession.countDocuments(),8);
  console.log('PASS all original session documents preserved');
 } finally {await mongoose.disconnect();await mongo.stop();}
})().catch(e=>{console.error(e);process.exitCode=1});
