import { Employee } from '../models/Employee.model';
import { LeaveRequest } from '../models/Leave.model';
import { notificationRepository } from '../repositories/NotificationRepository';
import { dateInTimeZone } from './attendance.service';
import { logger } from '../utils/logger';

interface LeaveEmployee {
  _id: unknown;
  firstName: string;
  lastName?: string;
  isAdmin: boolean;
  reportingManager?: unknown;
  branch?: { name?: string; timezone?: string } | null;
}
interface ApprovedLeave {
  employee: unknown;
  startDate: Date;
  endDate: Date;
}
interface LeaveActor { id: string; isAdmin: boolean; }

export interface UpcomingLeaveEntry {
  employeeId: string;
  employeeName: string;
  branchName?: string;
  date: string; // UTC-encoded calendar day, NOT a local timestamp.
  dayOffset: 1 | 2;
}

export function addCalendarDays(day: string, offset: number): string {
  const value = new Date(`${day}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

export function employeeCalendarDays(employee: LeaveEmployee, now: Date): [string, string] {
  let today: string;
  try {
    today = dateInTimeZone(now, employee.branch?.timezone || 'UTC');
  } catch {
    // An invalid legacy branch timezone must not block other employees' reminders.
    today = dateInTimeZone(now, 'UTC');
  }
  return [addCalendarDays(today, 1), addCalendarDays(today, 2)];
}

/** LeaveRequest dates are calendar dates (the existing leave balance uses UTC dates). */
export function buildUpcomingLeaveEntries(employees: LeaveEmployee[], requests: ApprovedLeave[], now: Date): UpcomingLeaveEntry[] {
  const datesByEmployee = new Map<string, Set<string>>();
  const employeeById = new Map(employees.map(employee => [String(employee._id), employee]));
  const ranges = new Map(employees.map(employee => [String(employee._id), employeeCalendarDays(employee, now)]));
  for (const request of requests) {
    const id = String(request.employee);
    const dates = ranges.get(id);
    if (!dates) continue;
    const from = request.startDate.toISOString().slice(0, 10);
    const to = request.endDate.toISOString().slice(0, 10);
    for (const date of dates) {
      if (from <= date && to >= date) {
        if (!datesByEmployee.has(id)) datesByEmployee.set(id, new Set());
        datesByEmployee.get(id)!.add(date);
      }
    }
  }
  const entries: UpcomingLeaveEntry[] = [];
  for (const [employeeId, dates] of datesByEmployee) {
    const employee = employeeById.get(employeeId)!;
    const [tomorrow] = ranges.get(employeeId)!;
    const employeeName = [employee.firstName, employee.lastName].filter(Boolean).join(' ');
    for (const date of dates) entries.push({
      employeeId, employeeName, branchName: employee.branch?.name, date,
      dayOffset: date === tomorrow ? 1 : 2,
    });
  }
  return entries.sort((a,b) => a.dayOffset - b.dayOffset || a.date.localeCompare(b.date) ||
    a.employeeName.localeCompare(b.employeeName) || a.employeeId.localeCompare(b.employeeId));
}

function activeEmployeesFilter(actor?: LeaveActor) {
  return {
    status: 'active',
    isDeleted: { $ne: true },
    // Preserve the existing rule that non-admin users cannot view admin employees.
    // A manager sees only direct reports, not all employees or another team's data.
    ...(actor && !actor.isAdmin ? { reportingManager: actor.id, isAdmin: { $ne: true }, _id: { $ne: actor.id } } : {}),
  };
}

async function findEmployees(actor?: LeaveActor): Promise<LeaveEmployee[]> {
  const result = await Employee.find(activeEmployeesFilter(actor))
    .select('_id firstName lastName isAdmin reportingManager branch')
    .populate('branch', 'name timezone')
    .lean();
  return result as unknown as LeaveEmployee[];
}

async function findUpcomingEntries(employees: LeaveEmployee[], now: Date) {
  if (!employees.length) return [];
  const dates = employees.flatMap(employee => employeeCalendarDays(employee, now)).sort();
  const from = new Date(`${dates[0]}T00:00:00.000Z`);
  const to = new Date(`${dates[dates.length - 1]}T23:59:59.999Z`);
  const requests = await LeaveRequest.find({
    employee: { $in: employees.map(employee => employee._id) },
    status: 'approved', isDeleted: { $ne: true },
    startDate: { $lte: to }, endDate: { $gte: from },
  }).select('employee startDate endDate').lean();
  return buildUpcomingLeaveEntries(employees, requests, now);
}

export async function listUpcomingLeave(actor: LeaveActor, now = new Date()) {
  // Only the minimum name/date/branch data is returned. Never include the leave
  // reason, type, full employee object, or approval notes.
  return findUpcomingEntries(await findEmployees(actor), now);
}

export function reminderRecipients(employee: LeaveEmployee, employees: LeaveEmployee[]): string[] {
  const employeeId = String(employee._id);
  const activeById = new Map(employees.map(person => [String(person._id), person]));
  const recipients = new Set(employees.filter(person => person.isAdmin).map(person => String(person._id)));
  if (!employee.isAdmin && employee.reportingManager) {
    const managerId = String(employee.reportingManager);
    if (activeById.has(managerId)) recipients.add(managerId);
  }
  recipients.delete(employeeId);
  return [...recipients].sort();
}

export async function runUpcomingLeaveReminders(now = new Date()): Promise<number> {
  const employees = await findEmployees();
  const byId = new Map(employees.map(employee => [String(employee._id), employee]));
  const entries = await findUpcomingEntries(employees, now);
  let inserted = 0;
  // No request on the following day or pending/rejected record triggers a reminder.
  for (const entry of entries.filter(item => item.dayOffset === 1)) {
    const employee = byId.get(entry.employeeId)!;
    const dateText = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
      .format(new Date(`${entry.date}T00:00:00.000Z`));
    for (const recipient of reminderRecipients(employee, employees)) {
      if (await notificationRepository.createLeaveReminderOnce({
        recipient, employeeId: entry.employeeId, date: entry.date,
        title: 'Upcoming leave',
        message: `${entry.employeeName} is on approved leave on ${dateText}.`,
      })) inserted++;
    }
  }
  return inserted;
}

/** Run at startup and every five minutes. Database deduplication works across restarts and instances. */
export function startUpcomingLeaveReminderJob(intervalMs = 5 * 60_000) {
  let running = false;
  let stopped = false;
  let indexReady = false;
  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      if (!indexReady) {
        await notificationRepository.ensureLeaveReminderIndex();
        indexReady = true;
      }
      const count = await runUpcomingLeaveReminders();
      if (count) logger.info(`Created ${count} upcoming leave reminder(s)`);
    } catch (error) {
      // A temporary database failure must not stop the job or API. Retry next tick.
      logger.error('Upcoming leave reminder scan failed', error);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref();
  return () => { stopped = true; clearInterval(timer); };
}
