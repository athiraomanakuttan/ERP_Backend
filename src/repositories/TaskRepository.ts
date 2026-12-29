import { ClientSession } from 'mongoose';
import { BaseRepository } from './BaseRepository';
import { Task, ITask, TaskStatus } from '../models/Task.model';
import { ResourceVisibilityScope } from '../utils/resourceAccess';
import { Project } from '../models/Project.model';
import { ClientCompany } from '../models/ClientCompany.model';

const POPULATE_FIELDS = [
  { path: 'project', select: 'name status' },
  { path: 'assignees', select: 'firstName lastName email' },
  { path: 'approvedBy', select: 'firstName lastName email' },
  { path: 'pendingApprover', select: 'firstName lastName email' },
  { path: 'submittedBy', select: 'firstName lastName email' },
  { path: 'createdBy', select: 'firstName lastName email' },
];

export class TaskRepository extends BaseRepository<ITask> {
  constructor() {
    super(Task);
  }

  accessFilter(actorId: string, scope: ResourceVisibilityScope, relatedProjectIds: string[] = []): Record<string, unknown> {
    if (scope === 'admin' || scope === 'all') return {};
    if (scope === 'assigned') {
      const related: Record<string, unknown>[] = [
        { assignees: actorId },
        { createdBy: actorId },
        { pendingApprover: actorId },
      ];
      if (relatedProjectIds.length) related.push({ project: { $in: relatedProjectIds } });
      return { $or: related };
    }
    return { _id: { $exists: false } };
  }


  async statusSummary(filter: Record<string, unknown>) {
    const query = Task.find({ ...filter, isDeleted: { $ne: true } });
    const match = query.cast(Task);
    const rows = await Task.aggregate<{ _id: string; count: number }>([
      { $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } },
    ]);
    const counts = Object.fromEntries(rows.map(row => [row._id, row.count]));
    return { total: rows.reduce((sum, row) => sum + row.count, 0), todo: counts.to_do ?? 0, progress: counts.in_progress ?? 0, hold: counts.on_hold ?? 0, pending: counts.pending_approval ?? 0, completed: counts.completed ?? 0, cancelled: counts.cancelled ?? 0, reopened: counts.reopened ?? 0 };
  }

  async filterOptions(actorId: string, scope: ResourceVisibilityScope, relatedProjectIds: string[] = []) {
    const taskFilter = {
      isDeleted: { $ne: true },
      ...this.accessFilter(actorId, scope, relatedProjectIds),
    };
    const projectIds = await Task.distinct('project', taskFilter);
    const projects = await Project.find({
      _id: { $in: projectIds },
      isDeleted: { $ne: true },
    })
      .select('_id name clientCompany')
      .sort({ name: 1 })
      .lean();

    const companyIds = [...new Set(projects.map((project) => project.clientCompany?.toString()).filter(Boolean))];
    const companies = await ClientCompany.find({
      _id: { $in: companyIds },
      isDeleted: { $ne: true },
    })
      .select('_id companyName')
      .sort({ companyName: 1 })
      .lean();

    return { projects, companies };
  }

  async findByProject(projectId: string): Promise<ITask[]> {
    return Task.find({ project: projectId, isDeleted: { $ne: true } });
  }

  async findByAssignee(employeeId: string): Promise<ITask[]> {
    return Task.find({ assignees: employeeId, isDeleted: { $ne: true } });
  }

  async findByIdPopulated(id: string): Promise<ITask | null> {
    return Task.findOne({ _id: id, isDeleted: { $ne: true } }).populate(POPULATE_FIELDS);
  }

  async findByIdScoped(id: string, actorId: string, scope: ResourceVisibilityScope, relatedProjectIds: string[] = [], session?: ClientSession): Promise<ITask | null> {
    return Task.findOne({ _id: id, isDeleted: { $ne: true }, ...this.accessFilter(actorId, scope, relatedProjectIds) }).session(session ?? null);
  }

  async findByIdPopulatedScoped(id: string, actorId: string, scope: ResourceVisibilityScope, relatedProjectIds: string[] = []): Promise<ITask | null> {
    return Task.findOne({ _id: id, isDeleted: { $ne: true }, ...this.accessFilter(actorId, scope, relatedProjectIds) }).populate(POPULATE_FIELDS);
  }

  async updateScoped(id: string, actorId: string, scope: ResourceVisibilityScope, relatedProjectIds: string[], update: Record<string, unknown>, expectedStatus?: TaskStatus, session?: ClientSession): Promise<ITask | null> {
    return Task.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true }, ...this.accessFilter(actorId, scope, relatedProjectIds), ...(expectedStatus ? { status: expectedStatus } : {}) },
      update,
      { new: true, runValidators: true, session }
    );
  }

  /** Apply a state transition only if the observed task is still in that state. */
  async transitionStatus(id: string, expected: TaskStatus, update: Record<string, unknown>, expectedUpdatedAt?: Date, session?: ClientSession): Promise<ITask | null> {
    return Task.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true }, status: expected, ...(expectedUpdatedAt ? { updatedAt: expectedUpdatedAt } : {}) },
      update,
      { new: true, runValidators: true, session }
    );
  }

  async visibleTaskIdsForProject(projectId: string, actorId: string, scope: ResourceVisibilityScope, managedProjectIds: string[] = []): Promise<string[]> {
    const ids = await Task.distinct('_id', { project: projectId, isDeleted: { $ne: true }, ...this.accessFilter(actorId, scope, managedProjectIds) });
    return ids.map(id => id.toString());
  }

  async softDeleteScoped(id: string, actorId: string, scope: ResourceVisibilityScope, relatedProjectIds: string[], session?: ClientSession): Promise<ITask | null> {
    return Task.findOneAndUpdate(
      { _id: id, isDeleted: { $ne: true }, ...this.accessFilter(actorId, scope, relatedProjectIds) },
      { isDeleted: true },
      { new: true, session }
    );
  }

  async paginatePopulated(
    filter: Record<string, unknown>,
    { page = 1, limit = 20, sort = '-createdAt' }: { page?: number; limit?: number; sort?: string }
  ) {
    const query = { ...filter, isDeleted: { $ne: true } };
    const skip = (page - 1) * limit;
    const [items, total] = await Promise.all([
      Task.find(query).sort(sort).skip(skip).limit(limit).populate(POPULATE_FIELDS),
      Task.countDocuments(query),
    ]);
    return { items, total, page, limit, totalPages: Math.ceil(total / limit) || 1 };
  }
}

export const taskRepository = new TaskRepository();
