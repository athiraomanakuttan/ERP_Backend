// Isolated repository contract regression: asserts the exact aggregation stages,
// and confirms pagination/summary come from the same filtered result.
const assert = require('node:assert/strict');
const { Types } = require('mongoose');
const { TaskWorkSession } = require('../dist/models/TaskWorkSession.model');
const { Task } = require('../dist/models/Task.model');
const { TaskWorkSessionRepository } = require('../dist/repositories/TaskWorkSessionRepository');
const repo = new TaskWorkSessionRepository();
const employeeId = new Types.ObjectId(), taskId = new Types.ObjectId(), projectId = new Types.ObjectId();
let captured, response;
TaskWorkSession.aggregate = async pipeline => { captured=pipeline; return response; };
(async()=>{
 const activeRow={_id:new Types.ObjectId(),employee:{_id:employeeId,firstName:'Employee'},task:{_id:taskId,title:'Valid task'},endTime:null};
 response=[{items:[activeRow],summary:[{_id:null,totalSeconds:90,manualSessions:1,runningSessions:1,sessionCount:2}]}];
 const result=await repo.listDetailed({}, {page:1,limit:1});
 assert.deepEqual(result.items,[activeRow]);
 assert.equal(result.total,2);assert.equal(result.totalPages,2);assert.equal(result.summary.totalSeconds,90);assert.equal(result.summary.runningSessions,1);
 for(const [i,name,as,fields] of [[1,'tasks','taskDoc',{title:1,project:1}],[3,'employees','employeeDoc',{firstName:1,lastName:1,email:1}]]){
  assert.equal(captured[i].$lookup.from,name);
  assert.deepEqual(captured[i].$lookup.let,{ref:i===1?'$task':'$employee'});
  assert.deepEqual(captured[i].$lookup.pipeline,[{$match:{isDeleted:{$ne:true},$expr:{$eq:['$_id','$$ref']}}},{$project:fields}]);
  assert.deepEqual(captured[i+1],{$unwind:'$'+as});
 }
 const facet=captured[5].$facet;
 assert.deepEqual(facet.items.slice(0,3),[{$sort:{startTime:-1,_id:-1}},{$skip:0},{$limit:1}]);
 assert.ok(facet.summary[0].$group.sessionCount);
 assert.equal(captured.length,6);
 assert.ok(facet.items.find(x=>x.$set)?.$set.task.$mergeObjects);
 console.log('PASS actual query excludes soft-deleted/missing refs before shared pagination and summary');
 // Scope and explicit user filters are both present, even when intersection is empty.
 const from=new Date('2026-12-01');const to=new Date('2026-12-30');
 Task.find=()=>({distinct:async()=>[taskId]});
 response=[{items:[],summary:[]}];
 const empty=await repo.listDetailed({project:String(projectId),task:String(taskId),employee:String(employeeId),allowedTaskIds:[],allowedEmployeeIds:[String(employeeId)],from,to,entryType:'manual',running:false},{page:3,limit:10});
 const q=captured[0].$match;
 assert.equal(String(q.employee),String(employeeId));assert.equal(String(q.task),String(taskId));
 assert.deepEqual(q.$and,[{task:{$in:[]}},{employee:{$in:[employeeId]}}]);
 assert.deepEqual(q.startTime,{$gte:from,$lte:to}); assert.equal(q.entryType,'manual');assert.deepEqual(q.endTime,{$ne:null});
 assert.deepEqual(captured[5].$facet.items.slice(1,3),[{$skip:20},{$limit:10}]);
 assert.deepEqual(empty,{items:[],total:0,page:3,limit:10,totalPages:1,summary:{totalSeconds:0,manualSessions:0,runningSessions:0,sessionCount:0}});
 console.log('PASS all-empty response and explicit date/source/running/permission filters preserved');
 const capped=await repo.listDetailed({}, {page:0,limit:100000});
 assert.equal(capped.page,1);assert.equal(capped.limit,100);
 console.log('PASS pagination bounded safely');
})().catch(e=>{console.error(e);process.exitCode=1});
