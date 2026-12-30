import { Notification, INotification, NotificationType, leaveReminderIndexOptions } from '../models/Notification.model';

export class NotificationRepository {
  async create(payload: {
    recipient: string;
    type: NotificationType;
    title: string;
    message: string;
    relatedEntityType?: string;
    relatedEntityId?: string;
  }): Promise<INotification> {
    return Notification.create(payload);
  }

  async ensureLeaveReminderIndex() {
    // Explicitly ensure the database uniqueness invariant even when autoIndex is disabled.
    await Notification.collection.createIndex({ reminderKey: 1 }, leaveReminderIndexOptions);
  }

  async createLeaveReminderOnce(payload: {
    recipient: string;
    employeeId: string;
    date: string;
    title: string;
    message: string;
  }): Promise<boolean> {
    const reminderKey = `leave:${payload.recipient}:${payload.employeeId}:${payload.date}`;
    const now = new Date();
    try {
      const result = await Notification.updateOne({ reminderKey }, {
        $setOnInsert: {
          reminderKey, recipient: payload.recipient, type: 'leave_upcoming',
          title: payload.title, message: payload.message, relatedEntityType: 'Employee',
          relatedEntityId: payload.employeeId, isRead: false, createdAt: now, updatedAt: now,
        }
      }, { upsert: true, timestamps: false, runValidators: true });
      return result.upsertedCount === 1;
    } catch (error) {
      // Two workers may race to upsert. Only swallow the duplicate if this same
      // reminder is already present; never hide another DB failure.
      if ((error as { code?: number })?.code === 11000 &&
          await Notification.exists({ reminderKey })) return false;
      throw error;
    }
  }

  async findForRecipient(recipientId: string, unreadOnly = false): Promise<INotification[]> {
    const filter: Record<string, unknown> = { recipient: recipientId };
    if (unreadOnly) filter.isRead = false;
    return Notification.find(filter).sort('-createdAt').limit(100);
  }

  async markRead(id: string, recipientId: string): Promise<INotification | null> {
    return Notification.findOneAndUpdate({ _id: id, recipient: recipientId }, { isRead: true }, { new: true });
  }

  async markAllRead(recipientId: string): Promise<void> {
    await Notification.updateMany({ recipient: recipientId, isRead: false }, { isRead: true });
  }
}

export const notificationRepository = new NotificationRepository();
