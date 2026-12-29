import { ClientSession } from 'mongoose';
import { AttendanceSession } from '../models/Attendance.model';
import { attendanceRepository } from '../repositories/AttendanceRepository';
import { employeeRepository } from '../repositories/EmployeeRepository';
import { taskWorkSessionRepository } from '../repositories/TaskWorkSessionRepository';
import { employeeWorkKey, runWorkStateTransaction } from '../utils/workStateTransaction';
import { AppError } from '../utils/AppError';
import { getEmployeeVisibilityScope } from '../utils/employeeAccess';

export function dateInTimeZone(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function zonedLocalDateTimeToUtc(workDate: string, time: string, timeZone: string): Date {
  const [year, month, day] = workDate.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const guess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(guess));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return new Date(guess - (localAsUtc - guess));
}

interface AttendanceActor {
  id: string;
  isAdmin: boolean;
  permissionKeys: string[];
}

export class AttendanceService {
  private async employeeAttendanceContext(employeeId: string) {
    const employee = await employeeRepository.findByIdPopulated(employeeId);
    if (!employee) throw AppError.notFound('Employee not found');
    const branch = employee.branch as unknown as { timezone?: string; workingEndTime?: string };
    return { employee, timezone: branch?.timezone || 'UTC', workingEndTime: branch?.workingEndTime || '23:59' };
  }

  // Convert the next local midnight so today's timer is never affected by a prior-day repair.
  private startOfNextWorkDate(workDate: string, timezone: string): Date {
    const next = new Date(`${workDate}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    return zonedLocalDateTimeToUtc(next.toISOString().slice(0, 10), '00:00', timezone);
  }

  private async reconcileStaleLocked(employeeId: string, timezone: string, workingEndTime: string, dbSession: ClientSession, now: Date) {
    const today = dateInTimeZone(now, timezone);
    const stale = await attendanceRepository.findStaleOpenSessionsForEmployee(employeeId, today, dbSession);
    if (new Set(stale.map(row => row.workDate)).size !== stale.length) {
      throw AppError.conflict('Multiple open attendance records exist for the same day. An administrator must review them.');
    }
    for (const row of stale) {
      const cutoff = zonedLocalDateTimeToUtc(row.workDate, workingEndTime, timezone);
      // Never end before a known check-in or break event (e.g. an employee worked late).
      const nextDay = this.startOfNextWorkDate(row.workDate, timezone);
      const running = await taskWorkSessionRepository.findAllRunningForEmployee(employeeId, dbSession);
      const timerStarts = running.filter(timer => timer.startTime >= row.checkInTime && timer.startTime < nextDay).map(timer => timer.startTime);
      const observed = [row.checkInTime, ...timerStarts, ...row.breaks.flatMap(entry => [entry.breakStart, ...(entry.breakEnd ? [entry.breakEnd] : [])])];
      const checkout = new Date(Math.max(cutoff.getTime(), ...observed.map(date => date.getTime())));
      if (!Number.isFinite(checkout.getTime()) || checkout > now) throw AppError.conflict('The stale attendance record has invalid timestamps. Administrator review is required.');
      row.checkOutTime = checkout;
      for (const entry of row.breaks) if (!entry.breakEnd) entry.breakEnd = checkout;
      row.correctionReason = row.correctionReason || 'Automatically closed because checkout was missed on a past work day.';
      await row.save({ session: dbSession });
      await taskWorkSessionRepository.closeRunningForEmployee(employeeId, 'stale_checkout', checkout, dbSession, nextDay);
    }
  }

  async reconcileStaleOpenSessions(employeeId: string) {
    const { timezone, workingEndTime } = await this.employeeAttendanceContext(employeeId);
    const now = new Date();
    // Avoid creating coordination writes on every ordinary history/report read.
    if (!(await attendanceRepository.findStaleOpenSessionsForEmployee(employeeId, dateInTimeZone(now, timezone))).length) return;
    await runWorkStateTransaction([employeeWorkKey(employeeId)], dbSession =>
      this.reconcileStaleLocked(employeeId, timezone, workingEndTime, dbSession, now));
  }

  private async singleOpen(employeeId: string, date: string, dbSession: ClientSession) {
    const rows = await attendanceRepository.findOpenSessionsForEmployee(employeeId, dbSession);
    if (rows.length > 1) throw AppError.conflict('Multiple open attendance sessions need administrator review.');
    return rows[0]?.workDate === date ? rows[0] : null;
  }

  async checkIn(employeeId: string) {
    const { timezone, workingEndTime } = await this.employeeAttendanceContext(employeeId);
    return runWorkStateTransaction([employeeWorkKey(employeeId)], async dbSession => {
      const now = new Date();
      await this.reconcileStaleLocked(employeeId, timezone, workingEndTime, dbSession, now);
      const date = dateInTimeZone(now, timezone);
      if ((await attendanceRepository.findOpenSessionsForEmployee(employeeId, dbSession)).length) {
        throw AppError.conflict('You already have an open attendance session.');
      }
      if (await attendanceRepository.hasOverlap(employeeId, undefined, now, null, dbSession)) throw AppError.conflict('A conflicting attendance record needs administrator review.');
      return attendanceRepository.checkIn(employeeId, date, now, dbSession);
    });
  }

  async checkOut(employeeId: string) {
    await this.reconcileStaleOpenSessions(employeeId);
    const { timezone } = await this.employeeAttendanceContext(employeeId);
    return runWorkStateTransaction([employeeWorkKey(employeeId)], async dbSession => {
      const now = new Date();
      const row = await this.singleOpen(employeeId, dateInTimeZone(now, timezone), dbSession);
      if (!row) throw AppError.badRequest('You are not currently checked in today');
      row.checkOutTime = now;
      for (const entry of row.breaks) if (!entry.breakEnd) entry.breakEnd = now;
      await taskWorkSessionRepository.closeRunningForEmployee(employeeId, 'checkout', now, dbSession);
      await row.save({ session: dbSession });
      return row;
    });
  }

  async startBreak(employeeId: string) {
    await this.reconcileStaleOpenSessions(employeeId);
    const { timezone } = await this.employeeAttendanceContext(employeeId);
    return runWorkStateTransaction([employeeWorkKey(employeeId)], async dbSession => {
      const now = new Date();
      const row = await this.singleOpen(employeeId, dateInTimeZone(now, timezone), dbSession);
      if (!row) throw AppError.badRequest('You must be checked in today to start a break');
      if (row.breaks.some(entry => !entry.breakEnd)) throw AppError.conflict('You are already on a break');
      row.breaks.push({ breakStart: now, breakEnd: null });
      await taskWorkSessionRepository.closeRunningForEmployee(employeeId, 'break_start', now, dbSession);
      await row.save({ session: dbSession });
      return row;
    });
  }

  async endBreak(employeeId: string) {
    await this.reconcileStaleOpenSessions(employeeId);
    const { timezone } = await this.employeeAttendanceContext(employeeId);
    return runWorkStateTransaction([employeeWorkKey(employeeId)], async dbSession => {
      const now = new Date();
      const row = await this.singleOpen(employeeId, dateInTimeZone(now, timezone), dbSession);
      if (!row) throw AppError.badRequest('You must be checked in today to end a break');
      const open = row.breaks.filter(entry => !entry.breakEnd);
      if (open.length !== 1) throw AppError.badRequest(open.length ? 'Multiple active breaks need administrator review' : 'There is no active break to end');
      open[0].breakEnd = now;
      await row.save({ session: dbSession });
      return row;
    });
  }

  async myToday(employeeId: string) {
    await this.reconcileStaleOpenSessions(employeeId);
    const { timezone } = await this.employeeAttendanceContext(employeeId);
    const workDate = dateInTimeZone(new Date(), timezone);
    const sessions = await attendanceRepository.findByEmployeeAndDate(employeeId, workDate);
    return { sessions, workDate, timezone };
  }

  async history(employeeId: string, from: string, to: string) {
    await this.reconcileStaleOpenSessions(employeeId);
    return attendanceRepository.findByEmployeeRange(employeeId, from, to);
  }

  private async assertEmployeeInAttendanceScope(actor: AttendanceActor, employeeId: string) {
    if (actor.isAdmin) return;
    if (!actor.permissionKeys.includes('attendance:view') && !actor.permissionKeys.includes('attendance:edit')) {
      throw AppError.forbidden('You do not have permission to access employee attendance');
    }
    const scope = getEmployeeVisibilityScope(actor);
    if (scope === 'none') throw AppError.forbidden('Employee visibility is required to access team attendance');
    const employee = await employeeRepository.findByIdPopulatedScoped(employeeId, actor.id, scope);
    if (!employee) throw AppError.forbidden('This employee is outside your allowed employee scope');
  }

  async scopedHistory(actor: AttendanceActor, employeeId: string, from: string, to: string) {
    await this.assertEmployeeInAttendanceScope(actor, employeeId);
    await this.reconcileStaleOpenSessions(employeeId);
    return attendanceRepository.findByEmployeeRange(employeeId, from, to);
  }

  async teamEmployeeOptions(actor: AttendanceActor) {
    const scope = getEmployeeVisibilityScope(actor);
    if (!actor.isAdmin && (!actor.permissionKeys.includes('attendance:view') || scope === 'none')) {
      throw AppError.forbidden('Employee visibility is required to access team attendance');
    }
    return employeeRepository.findActiveRefsScoped(actor.id, scope);
  }

  async teamHistory(actor: AttendanceActor, from: string, to: string, employeeId?: string) {
    if (employeeId) return this.scopedHistory(actor, employeeId, from, to);
    const scope = getEmployeeVisibilityScope(actor);
    if (!actor.isAdmin && scope === 'none') throw AppError.forbidden('Employee visibility is required to access team attendance');
    const employeeIds = await employeeRepository.findIdsScoped(actor.id, scope);
    await Promise.all(employeeIds.map((employeeId) => this.reconcileStaleOpenSessions(employeeId)));
    return attendanceRepository.findByEmployeesRange(employeeIds, from, to);
  }

  async correct(sessionId: string, correction: { checkInTime?: Date; checkOutTime?: Date; correctionReason: string }, actor: AttendanceActor) {
    const existing = await AttendanceSession.findById(sessionId);
    if (!existing) throw AppError.notFound('Attendance record not found');
    const employeeId = existing.employee.toString();
    await this.assertEmployeeInAttendanceScope(actor, employeeId);
    const { timezone } = await this.employeeAttendanceContext(employeeId);
    return runWorkStateTransaction([employeeWorkKey(employeeId)], async dbSession => {
      const row = await AttendanceSession.findById(sessionId).session(dbSession);
      if (!row) throw AppError.notFound('Attendance record not found');
      const wasOpen = !row.checkOutTime;
      const start = correction.checkInTime ?? row.checkInTime;
      const end = correction.checkOutTime ?? row.checkOutTime;
      const now = new Date();
      if (!Number.isFinite(start.getTime()) || start > now || (end && (!Number.isFinite(end.getTime()) || end > now || end <= start))) {
        throw AppError.badRequest('Check-out must be after check-in, and attendance times cannot be in the future.');
      }
      if (dateInTimeZone(start, timezone) !== row.workDate) throw AppError.badRequest('Check-in must remain on the original branch work date.');
      // Validate every break against the merged correction, preserving the stored order.
      let previousEnd = start;
      for (const entry of row.breaks) {
        const breakEnd = entry.breakEnd ?? end;
        if (entry.breakStart < previousEnd || entry.breakStart < start || entry.breakStart > now
            || (end && entry.breakStart > end) || (breakEnd && (breakEnd < entry.breakStart || breakEnd > now || (end && breakEnd > end)))) {
          throw AppError.badRequest('Correction would create an invalid or overlapping break interval.');
        }
        if (!breakEnd && entry !== row.breaks[row.breaks.length - 1]) throw AppError.badRequest('An open break must be the final break.');
        if (!entry.breakEnd && end) entry.breakEnd = end;
        previousEnd = breakEnd ?? now;
      }
      if (await attendanceRepository.hasOverlap(employeeId, sessionId, start, end, dbSession)) {
        throw AppError.conflict('Corrected attendance overlaps another attendance session.');
      }
      row.checkInTime = start;
      row.checkOutTime = end;
      row.correctionReason = correction.correctionReason;
      row.correctedBy = actor.id as never;
      if (wasOpen && end) await taskWorkSessionRepository.closeRunningForEmployee(employeeId, 'attendance_corrected', end, dbSession, this.startOfNextWorkDate(row.workDate, timezone));
      await row.save({ session: dbSession });
      return row;
    });
  }

}
export const attendanceService = new AttendanceService();
