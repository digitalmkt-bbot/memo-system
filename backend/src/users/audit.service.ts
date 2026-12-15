import { Injectable } from '@nestjs/common';
import { PrismaService } from '../db/prisma.service';

/**
 * System-wide audit log (admin only). Every memo action (create / submit / approve /
 * reject / edit / close / delete ...) plus user-management and sign-in events are
 * written to the audit_log table; this service lists them with filters + paging.
 */
@Injectable()
export class AuditService {
  constructor(private prisma: PrismaService) {}

  // Filter categories → the raw action names they cover.
  private readonly CATEGORIES: Record<string, { in?: string[]; startsWith?: string[] }> = {
    create: { in: ['created'] },
    submit: { in: ['submitted'] },
    approve: { in: ['owner_approved'], startsWith: ['approved'] },
    reject: { in: ['rejected', 'reject_reason_edited'] },
    edit: { in: ['edited', 'edited_by_approver'] },
    status: { in: ['cancelled', 'held'], startsWith: ['status_override'] },
    close: { in: ['forwarded', 'settle', 'settle_over', 'substitute_saved'] },
    review: { in: ['reviewed_by_marcom', 'unreviewed_by_marcom'] },
    attach: { in: ['attachment_added'] },
    delete: { in: ['memo_deleted'] },
    user: { in: ['user_created', 'user_updated', 'user_deleted', 'password_changed'] },
    login: { in: ['login', 'login_failed'] },
  };

  async list(q: { from?: string; to?: string; userId?: string; category?: string; q?: string; page?: string; pageSize?: string }) {
    const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
    const pageSize = Math.min(5000, Math.max(1, parseInt(q.pageSize || '50', 10) || 50));
    const and: any[] = [];

    // Dates come from the browser as YYYY-MM-DD in Thai time (UTC+7).
    if (q.from || q.to) {
      const createdAt: any = {};
      if (q.from) createdAt.gte = new Date(`${q.from}T00:00:00.000+07:00`);
      if (q.to) createdAt.lte = new Date(`${q.to}T23:59:59.999+07:00`);
      and.push({ createdAt });
    }
    if (q.userId) and.push({ userId: Number(q.userId) });
    const cat = q.category ? this.CATEGORIES[q.category] : undefined;
    if (cat) {
      const or: any[] = [];
      if (cat.in?.length) or.push({ action: { in: cat.in } });
      for (const p of cat.startsWith ?? []) or.push({ action: { startsWith: p } });
      and.push({ OR: or });
    }
    const term = (q.q || '').trim();
    if (term) {
      const memos = await this.prisma.memo.findMany({
        where: { OR: [{ memoNo: { contains: term, mode: 'insensitive' } }, { subject: { contains: term, mode: 'insensitive' } }] },
        select: { id: true },
        take: 2000,
      });
      const or: any[] = [{ detail: { contains: term, mode: 'insensitive' } }, { action: { contains: term, mode: 'insensitive' } }];
      if (memos.length) or.push({ memoId: { in: memos.map((m) => m.id) } });
      and.push({ OR: or });
    }
    const where = and.length ? { AND: and } : {};

    const [total, rows] = await Promise.all([
      this.prisma.auditLog.count({ where }),
      this.prisma.auditLog.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip: (page - 1) * pageSize, take: pageSize }),
    ]);

    // Join the actor and the memo (the audit table has no relations of its own).
    const userIds = [...new Set(rows.map((r) => r.userId).filter((x): x is number => x != null))];
    const memoIds = [...new Set(rows.map((r) => r.memoId).filter((x): x is number => x != null))];
    type U = { id: number; name: string; email: string; role: string };
    type M = { id: number; memoNo: string | null; subject: string };
    const users: U[] = userIds.length
      ? await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true, role: true } })
      : [];
    const memos: M[] = memoIds.length
      ? await this.prisma.memo.findMany({ where: { id: { in: memoIds } }, select: { id: true, memoNo: true, subject: true } })
      : [];
    const uMap = new Map<number, U>(users.map((u) => [u.id, u] as [number, U]));
    const mMap = new Map<number, M>(memos.map((m) => [m.id, m] as [number, M]));

    return {
      total,
      page,
      pageSize,
      rows: rows.map((r) => {
        const u = r.userId != null ? uMap.get(r.userId) : undefined;
        const m = r.memoId != null ? mMap.get(r.memoId) : undefined;
        return {
          id: r.id,
          createdAt: r.createdAt,
          action: r.action,
          detail: r.detail,
          userId: r.userId,
          userName: u?.name ?? (r.userId != null ? `ผู้ใช้ #${r.userId} (ถูกลบ)` : null),
          userEmail: u?.email ?? null,
          userRole: u?.role ?? null,
          memoId: m ? r.memoId : null,
          memoNo: m?.memoNo ?? null,
          memoSubject: m?.subject ?? null,
        };
      }),
    };
  }
}
