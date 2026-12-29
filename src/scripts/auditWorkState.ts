// Read-only pre-deployment check. Never repairs or changes employee history.
import mongoose from 'mongoose';
import { AttendanceSession } from '../models/Attendance.model';
import { TaskWorkSession } from '../models/TaskWorkSession.model';
import { Task } from '../models/Task.model';

async function main() {
  const uri = process.env.EMS_AUDIT_MONGODB_URI;
  if (!uri || !process.argv.includes('--read-only')) throw new Error('Supply EMS_AUDIT_MONGODB_URI for a read-only account and --read-only.');
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  try {
    const [duplicateAttendance, duplicateTimers, orphanTimers, invalidAttendance, invalidTaskTime] = await Promise.all([
      AttendanceSession.aggregate([
        { $match: { checkOutTime: null } },
        { $group: { _id: '$employee', count: { $sum: 1 }, recordIds: { $push: '$_id' } } },
        { $match: { count: { $gt: 1 } } },
      ]),
      TaskWorkSession.aggregate([
        { $match: { endTime: null } },
        { $group: { _id: '$employee', count: { $sum: 1 }, recordIds: { $push: '$_id' } } },
        { $match: { count: { $gt: 1 } } },
      ]),
      TaskWorkSession.aggregate([
        { $match: { endTime: null } },
        { $lookup: { from: Task.collection.name, localField: 'task', foreignField: '_id', as: 'taskDoc' } },
        { $unwind: { path: '$taskDoc', preserveNullAndEmptyArrays: true } },
        { $match: { $or: [
          { taskDoc: { $exists: false } },
          { 'taskDoc.isDeleted': true },
          { 'taskDoc.status': { $in: ['completed', 'cancelled', 'pending_approval', 'on_hold'] } },
          { $expr: { $not: [{ $in: ['$employee', { $ifNull: ['$taskDoc.assignees', []] }] }] } },
        ] } },
        { $project: { _id: 1, employee: 1, task: 1, startTime: 1, taskStatus: '$taskDoc.status' } },
      ]),
      AttendanceSession.find({ checkOutTime: { $ne: null }, $expr: { $lt: ['$checkOutTime', '$checkInTime'] } }).select('_id employee workDate checkInTime checkOutTime').lean(),
      TaskWorkSession.find({ endTime: { $ne: null }, $expr: { $lt: ['$endTime', '$startTime'] } }).select('_id employee task startTime endTime').lean(),
    ]);
    console.log(JSON.stringify({
      readyForUniqueIndexes: duplicateAttendance.length === 0 && duplicateTimers.length === 0,
      counts: { duplicateAttendanceEmployees: duplicateAttendance.length, duplicateTimerEmployees: duplicateTimers.length, orphanTimers: orphanTimers.length, invalidAttendance: invalidAttendance.length, invalidTaskTime: invalidTaskTime.length },
      duplicateAttendance, duplicateTimers, orphanTimers, invalidAttendance, invalidTaskTime,
      note: 'Read-only snapshot. Resolve duplicates and review orphan/invalid records with actual evidence before deploying. No history was modified.',
    }, null, 2));
    if (duplicateAttendance.length || duplicateTimers.length) process.exitCode = 2;
  } finally { await mongoose.disconnect(); }
}
main().catch(error => { console.error('Work-state audit failed:', error instanceof Error ? error.message : 'Unknown error'); process.exitCode = 1; });
