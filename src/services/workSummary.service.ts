import { Task } from '../models/Task.model';
import { Project } from '../models/Project.model';
import { getEmployeeVisibilityScope, EmployeeAccessContext } from '../utils/employeeAccess';
import { getProjectVisibilityScope, getTaskVisibilityScope } from '../utils/resourceAccess';
import { employeeRepository } from '../repositories/EmployeeRepository';
import { projectRepository } from '../repositories/ProjectRepository';
import { taskRepository } from '../repositories/TaskRepository';
import { AppError } from '../utils/AppError';
import { taskWorkSessionRepository } from '../repositories/TaskWorkSessionRepository';

function monthRange(month: string): { from: Date; to: Date } {
  const [y, m] = month.split('-').map(Number);
  const from = new Date(Date.UTC(y, m - 1, 1));
  const to = new Date(Date.UTC(y, m, 0, 23, 59, 59));
  return { from, to };
}

export class WorkSummaryService {
  /** Objective, recorded-time-based summary only - no subjective rating (spec section 16). */
  async summarize(actor: EmployeeAccessContext, employeeId: string, params: { month?: string; from?: string; to?: string }) {
    if (!actor.isAdmin && employeeId !== actor.id) {
      const scope = getEmployeeVisibilityScope(actor);
      const employee = scope === 'none' ? null : await employeeRepository.findByIdPopulatedScoped(employeeId, actor.id, scope);
      if (!employee) throw AppError.forbidden('You do not have permission to view this employee’s work summary');
    }
    const projectScope = getProjectVisibilityScope(actor);
    const taskScope = getTaskVisibilityScope(actor);
    const managedProjectIds = taskScope === 'assigned' ? await projectRepository.findManagedIds(actor.id) : [];
    const taskAccess = taskRepository.accessFilter(actor.id, taskScope, managedProjectIds);
    const projectAccess = projectRepository.accessFilter(actor.id, projectScope);
    const taskFilter = { assignees: employeeId, isDeleted: { $ne: true }, ...taskAccess };
    const accessibleTaskIds = actor.isAdmin ? undefined : (await Task.distinct('_id', taskFilter)).map(id => id.toString());
    let from: Date | undefined;
    let to: Date | undefined;
    if (params.month) {
      ({ from, to } = monthRange(params.month));
    } else {
      if (params.from) from = new Date(params.from);
      if (params.to) to = new Date(params.to);
    }

    const [tasksAssigned, tasksCompleted, tasksPending, projects, totalSeconds] = await Promise.all([
      Task.countDocuments(taskFilter),
      Task.countDocuments({ ...taskFilter, status: 'completed' }),
      Task.countDocuments({
        ...taskFilter,
        status: { $nin: ['completed', 'cancelled'] },
      }),
      Project.find({ teamMembers: employeeId, isDeleted: { $ne: true }, ...projectAccess }).select('name status'),
      taskWorkSessionRepository.totalSecondsForEmployee(employeeId, from, to, accessibleTaskIds),
    ]);

    return {
      employeeId,
      period: params.month ?? { from: params.from, to: params.to },
      projectsAssigned: projects,
      tasksAssignedCount: tasksAssigned,
      tasksCompletedCount: tasksCompleted,
      tasksPendingCount: tasksPending,
      totalHoursWorked: Math.round((totalSeconds / 3600) * 100) / 100,
    };
  }
}
export const workSummaryService = new WorkSummaryService();
