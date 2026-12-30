const assert=require('node:assert/strict');
const {Employee}=require('../dist/models/Employee.model');
const {employeeService}=require('../dist/services/employee.service');
const admin={id:'admin',isAdmin:true,permissionKeys:[]};
const employee={id:'employee',isAdmin:false,permissionKeys:['employees:view_assigned']};
let query,limit;
Employee.find=(q)=>{query=q;return {limit:async n=>{limit=n;return []}}};
(async()=>{
 await employeeService.search(admin,'Maya',true);
 assert.deepEqual(query.isAdmin,{$ne:true});assert.equal(query.status,'active');assert.deepEqual(query.isDeleted,{$ne:true});assert.equal(limit,20);
 assert.ok(query.$and);console.log('PASS admin assignment search excludes all administrator accounts before limit');
 await employeeService.search(employee,'Maya',true);
 assert.deepEqual(query.isAdmin,{$ne:true});assert.deepEqual(query.$or,[{reportingManager:employee.id},{teamLead:employee.id}]);
 await assert.rejects(()=>employeeService.search({...employee,permissionKeys:[]},'Maya',true),/permission/i);
 console.log('PASS employee search retains restricted visibility');
 await employeeService.search(admin,'Maya');
 assert.equal(query.isAdmin,undefined);console.log('PASS ordinary admin employee-directory search unchanged');
})().catch(e=>{console.error(e);process.exitCode=1});
