import { ClientSession } from 'mongoose';
import { AttendanceSession, IAttendanceSession } from '../models/Attendance.model';

export class AttendanceRepository {
  async findOpenSessionForEmployee(employeeId: string, workDate?: string, session?: ClientSession): Promise<IAttendanceSession | null> {
    const filter: Record<string, unknown> = { employee: employeeId, checkOutTime: null };
    if (workDate) filter.workDate = workDate;
    return AttendanceSession.findOne(filter).sort({ checkInTime: -1 }).session(session ?? null);
  }


  async findOpenSessionsForEmployee(employeeId: string, session?: ClientSession): Promise<IAttendanceSession[]> {
    return AttendanceSession.find({ employee: employeeId, checkOutTime: null }).sort({ checkInTime: 1 }).session(session ?? null);
  }

  async findStaleOpenSessionsForEmployee(employeeId: string, beforeWorkDate: string, session?: ClientSession): Promise<IAttendanceSession[]> {
    return AttendanceSession.find({ employee: employeeId, checkOutTime: null, workDate: { $lt: beforeWorkDate } }).sort('workDate').session(session ?? null);
  }

  async findStaleOpenSessionsForEmployees(employeeIds: string[], beforeWorkDate: string): Promise<IAttendanceSession[]> {
    if (!employeeIds.length) return [];
    return AttendanceSession.find({ employee: { $in: employeeIds }, checkOutTime: null, workDate: { $lt: beforeWorkDate } }).sort('workDate');
  }

  async findByEmployeeAndDate(employeeId: string, workDate: string): Promise<IAttendanceSession[]> {
    return AttendanceSession.find({ employee: employeeId, workDate }).sort('checkInTime');
  }

  async findByEmployeeRange(employeeId: string, from: string, to: string): Promise<IAttendanceSession[]> {
    return AttendanceSession.find({ employee: employeeId, workDate: { $gte: from, $lte: to } }).sort('workDate');
  }

  async findByEmployeesRange(employeeIds: string[], from: string, to: string): Promise<IAttendanceSession[]> {
    if (employeeIds.length === 0) return [];
    return AttendanceSession.find({ employee: { $in: employeeIds }, workDate: { $gte: from, $lte: to } })
      .sort({ workDate: -1, checkInTime: -1 })
      .populate({ path: 'employee', select: 'firstName lastName email employeeCode branch', populate: { path: 'branch', select: 'timezone' } });
  }

  async checkIn(employeeId: string, workDate: string, now: Date, session: ClientSession): Promise<IAttendanceSession> {
    const [created] = await AttendanceSession.create([{ employee: employeeId, workDate, checkInTime: now, breaks: [] }], { session });
    return created;
  }

  async hasOverlap(employeeId: string, excludeId: string | undefined, start: Date, end: Date | null | undefined, session: ClientSession): Promise<boolean> {
    return !!(await AttendanceSession.exists({
      employee: employeeId, ...(excludeId ? { _id: { $ne: excludeId } } : {}),
      ...(end ? { checkInTime: { $lt: end } } : {}),
      $or: [{ checkOutTime: null }, { checkOutTime: { $gt: start } }],
    }).session(session));
  }

}

export const attendanceRepository = new AttendanceRepository();
