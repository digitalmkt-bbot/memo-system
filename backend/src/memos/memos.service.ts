import {
  BadRequestException, ForbiddenException, Injectable, NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../db/prisma.service';
import { JwtUser } from '../auth/jwt.strategy';
import { CreateMemoDto, UpdateMemoDto } from './dto/memo.dto';
import { MailService } from '../mail/mail.service';
import { PdfService } from './pdf.service';

const INCLUDE = {
  creator: { select: { name: true, role: true, email: true } },
  department: { select: { code: true, name: true } },
  company: { select: { code: true, name: true } },
  currentApprover: { select: { name: true, role: true } },
  items: { orderBy: { position: 'asc' as const } },
};

@Injectable()
export class MemosService {
  constructor(private prisma: PrismaService, private mail: MailService, private pdf: PdfService) {}

  private shape(m: any) {
    if (!m) return m;
    const { creator, department, company, currentApprover, items: rawItems, ...rest } = m;
    const items = (rawItems ?? []).map((it: any) => {
      const gross = (Number(it.qty) || 0) * (Number(it.unitPrice) || 0);
      const lineDiscount = Number(it.discount) || 0;
      const lineNet = Math.max(0, gross - lineDiscount);
      const lineTax = lineNet * ((Number(it.taxRate) || 0) / 100);
      return { ...it, excluded: !!it.excluded, gross, lineDiscount, lineNet, lineTax, lineTotal: lineNet + lineTax };
    });
    // Items the MD/Owner marked "ไม่อนุมัติ" are kept for display but do NOT count
    // toward any total. Totals are computed from the approved (non-excluded) lines.
    const live = items.filter((it: any) => !it.excluded);
    const hasExcluded = items.some((it: any) => it.excluded);
    // subtotal = net of per-line discounts; then subtract the overall discount.
    const subTotal = live.reduce((s: number, it: any) => s + it.lineNet, 0);
    const memoDiscount = Number(rest.discount) || 0;
    const totalAmount = Math.max(0, subTotal - memoDiscount);
    // tax = sum of per-line taxes; fall back to a flat 7% VAT for legacy memos
    // (vat=true but no per-line tax) so their historical totals stay correct.
    const perLineTax = live.reduce((s: number, it: any) => s + it.lineTax, 0);
    const vatAmount = perLineTax > 0 ? perLineTax : (rest.vat ? totalAmount * 0.07 : 0);
    const totalDiscount = live.reduce((s: number, it: any) => s + it.lineDiscount, 0) + memoDiscount;
    const grandTotal = totalAmount + vatAmount;
    return {
      ...rest,
      items,
      hasExcluded,
      subTotal,
      totalAmount,
      totalDiscount,
      vatAmount,
      grandTotal,
      creatorName: creator?.name ?? null,
      creatorRole: creator?.role ?? null,
      deptCode: department?.code ?? null,
      deptName: department?.name ?? null,
      companyCode: company?.code ?? null,
      companyName: company?.name ?? null,
      currentApproverName: currentApprover?.name ?? null,
      currentApproverRole: currentApprover?.role ?? null,
      // Eligible for the "ตรวจแล้วโดยปวีณา" review box? Yes for every memo except the
      // MD-direct ones (created by digital.mkt / asst_marcom / bd).
      reviewEligible: !this.DIRECT_MD_EMAILS.includes(String(creator?.email ?? '').toLowerCase()),
      // Owner is now an EQUAL co-approver with the MD (approves via the normal flow
      // at the executive step), not a separate post-approval signer — so the old
      // owner-sign-off button is disabled.
      ownerPending: false,
    };
  }

  /** sanitize incoming line items (drop rows without a name) */
  private cleanItems(items: any): any[] {
    if (!Array.isArray(items)) return [];
    return items
      .filter((it) => it && String(it.name ?? '').trim())
      .map((it, i) => ({
        position: i,
        name: String(it.name).trim(),
        detail: it.detail ? String(it.detail).trim() : null,
        qty: Number(it.qty) || 0,
        unit: it.unit ? String(it.unit).trim() : null,
        unitPrice: Number(it.unitPrice) || 0,
        discount: Number(it.discount) || 0,
        taxRate: Number(it.taxRate) || 0,
      }));
  }

  private async audit(memoId: number | null, userId: number, action: string, detail?: string) {
    await this.prisma.auditLog.create({ data: { memoId, userId, action, detail: detail ?? null } });
  }

  /**
   * The head of a department = a role 'manager' in that dept, or (for depts
   * without a manager, e.g. HR headed by the HRM) the dept's 'hrm'/'md'.
   */
  private async deptHeadId(companyId: number, departmentId: number, excludeId?: number): Promise<number | null> {
    for (const role of ['manager', 'hrm', 'md']) {
      const u = await this.prisma.user.findFirst({
        where: { role: role as any, active: true, companyId, departmentId, ...(excludeId ? { id: { not: excludeId } } : {}) },
        orderBy: { id: 'asc' },
      });
      if (u) return u.id;
    }
    return null;
  }

  private async pickManager(creatorId: number, companyId?: number, departmentId?: number) {
    const creator = await this.prisma.user.findUnique({ where: { id: creatorId } });
    if (!creator) return null;
    // route by the MEMO's company/department (may differ from the creator's own)
    const coId = companyId ?? creator.companyId;
    const deptId = departmentId ?? creator.departmentId ?? -1;
    // 1) explicit "first approver" assigned to this user (managerId) — admin's choice wins.
    //    Any active user may be chosen as first approver (not only role=manager).
    if (creator.managerId) {
      const m = await this.prisma.user.findFirst({ where: { id: creator.managerId, active: true } });
      if (m) return m.id;
    }
    // 2) the head of the memo's OWN department (never cross-department)
    const head = await this.deptHeadId(coId, deptId, creatorId);
    if (head) return head;
    // 3) escalate to the company HR head, then the MD — never grab a random
    //    manager from an unrelated department.
    for (const role of ['hrm', 'md']) {
      const u = await this.prisma.user.findFirst({
        where: { role: role as any, active: true, companyId: coId, id: { not: creatorId } }, orderBy: { id: 'asc' },
      });
      if (u) return u.id;
    }
    return null;
  }

  private async pickByRole(role: string, companyId?: number, excludeId?: number) {
    const u = await this.prisma.user.findFirst({
      where: { role: role as any, active: true, ...(companyId ? { companyId } : {}), ...(excludeId ? { id: { not: excludeId } } : {}) }, orderBy: { id: 'asc' },
    });
    return u?.id ?? null;
  }

  // Approval base = sum of line items (before VAT). Memos with no items = 0.
  private async memoTotal(db: any, memoId: number): Promise<number> {
    // Approval base = net of per-line discounts and the overall discount (pre-tax).
    const items = await db.memoItem.findMany({ where: { memoId }, select: { qty: true, unitPrice: true, discount: true } });
    const memo = await db.memo.findUnique({ where: { id: memoId }, select: { discount: true } });
    const net = items.reduce((s: number, it: any) => s + Math.max(0, (Number(it.qty) || 0) * (Number(it.unitPrice) || 0) - (Number(it.discount) || 0)), 0);
    return Math.max(0, net - (Number(memo?.discount) || 0));
  }
  // HR-approval categories: after the department head approves, these go to HR
  // (ฝ่ายบุคคล) who finalizes — they never route to the MD, regardless of amount.
  private readonly HR_APPROVAL_CATS = ['salary', 'allowance', 'fuel', 'island'];

  // Designated approver whose sign-off alone CLOSES a memo (no MD/Owner needed).
  // MD/Owner may view such a memo and its full history, but get NO approve button.
  private readonly EXCLUSIVE_APPROVER_EMAIL = 'rm@loveandaman.com';
  private exclusiveApproverIdCache: number | null = null;

  // Creators whose memos are signed off directly by the MD. Such memos are NOT
  // shown to นางสาวปวีณา (marcom@) and carry NO "ตรวจแล้วโดยปวีณา" checkbox.
  private readonly DIRECT_MD_EMAILS = ['digital.mkt@loveandaman.com', 'asst_marcom@loveandaman.com', 'bd@loveandaman.com'];
  // นางสาวปวีณา ฤทธยานนท์ (marcom@) may VIEW every memo (except the MD-direct ones
  // above) and tick a "ตรวจแล้วโดยปวีณา" box on each.
  private readonly MARCOM_EMAIL = 'marcom@loveandaman.com';
  private marcomIdCache: number | null | undefined = undefined;
  private async getMarcomId(): Promise<number | null> {
    if (this.marcomIdCache !== undefined) return this.marcomIdCache ?? null;
    const u = await this.prisma.user.findUnique({ where: { email: this.MARCOM_EMAIL }, select: { id: true } });
    const id = u?.id ?? null;
    this.marcomIdCache = id;
    return id;
  }
  private mdCreatorIdsCache: number[] | null = null;
  private async getMdDirectCreatorIds(): Promise<number[]> {
    if (this.mdCreatorIdsCache) return this.mdCreatorIdsCache;
    const us = await this.prisma.user.findMany({ where: { email: { in: this.DIRECT_MD_EMAILS } }, select: { id: true } });
    const ids = us.map((u) => u.id);
    this.mdCreatorIdsCache = ids;
    return ids;
  }
  private async getExclusiveApproverId(): Promise<number | null> {
    if (this.exclusiveApproverIdCache != null) return this.exclusiveApproverIdCache;
    const u = await this.prisma.user.findUnique({ where: { email: this.EXCLUSIVE_APPROVER_EMAIL }, select: { id: true } });
    if (u) this.exclusiveApproverIdCache = u.id;
    return u?.id ?? null;
  }

  private canApprove(user: JwtUser, memo: any, exclusiveApproverId?: number | null) {
    if (!['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'].includes(memo.status)) return false;
    // Memos routed to the designated first approver (นายอานนท์ / rm@): MD/Owner may
    // VIEW them and the full history, but get NO approve button while he is still the
    // current approver. Once he approves, it routes to the executive step and the
    // approve button appears for MD/Owner there.
    const isExclusive = exclusiveApproverId != null && memo.currentApproverId === exclusiveApproverId;
    // MD and Owner are the top authority (equal): they can approve ANY pending memo
    // at ANY step — EXCEPT one reserved for the exclusive approver above.
    if (user.role === 'md' || user.role === 'owner') return !isExclusive;
    if (memo.currentApproverId !== user.id) return false;
    if (memo.status === 'pending_manager') return true; // assigned first approver (any role)
    if (memo.status === 'pending_hrmd') return user.role === 'hrm';
    if (memo.status === 'pending_fc') return user.role === 'fc';
    return false;
  }

  // Cross-department viewers: specific users who may see EVERY memo in a set of
  // departments (beyond their own). e.g. pier.phuket@ sees all TLP + PKTP memos.
  private readonly CROSS_DEPT_VIEWERS: { email: string; deptCodes: string[] }[] = [
    { email: 'pier.phuket@loveandaman.com', deptCodes: ['TLP', 'PKTP'] },
  ];
  private crossDeptViewerCache: { userId: number; deptIds: number[] }[] | null = null;
  private async getCrossDeptViewers() {
    if (this.crossDeptViewerCache) return this.crossDeptViewerCache;
    const out: { userId: number; deptIds: number[] }[] = [];
    for (const v of this.CROSS_DEPT_VIEWERS) {
      const u = await this.prisma.user.findUnique({ where: { email: v.email }, select: { id: true } });
      if (!u) continue;
      const depts = await this.prisma.department.findMany({ where: { code: { in: v.deptCodes } }, select: { id: true } });
      if (depts.length) out.push({ userId: u.id, deptIds: depts.map((d) => d.id) });
    }
    this.crossDeptViewerCache = out;
    return out;
  }
  /** Returns the department ids a cross-department viewer may see, or null. */
  private async allowedDeptIdsFor(userId: number): Promise<number[] | null> {
    const viewers = await this.getCrossDeptViewers();
    const v = viewers.find((x) => x.userId === userId);
    return v ? v.deptIds : null;
  }

  /**
   * Department-level visibility:
   *  - executive / admin / hrm / md / fc : all memos
   *  - cross-department viewers : all memos in their allowed departments
   *  - manager & staff : memos in their OWN department only (same company);
   *    other people's drafts are hidden (only own drafts are visible).
   */
  private async visibilityScope(user: JwtUser): Promise<any> {
    if (['admin', 'executive', 'hrm', 'md', 'fc', 'owner'].includes(user.role)) return {};
    // นางสาวปวีณา (marcom@) sees EVERY memo except the MD-direct ones, plus her own drafts.
    const marcomId = await this.getMarcomId();
    if (marcomId && user.id === marcomId) {
      const mdCreators = await this.getMdDirectCreatorIds();
      return {
        ...(mdCreators.length ? { NOT: { createdBy: { in: mdCreators } } } : {}),
        OR: [{ status: { not: 'draft' } }, { createdBy: user.id }],
      };
    }
    const allowed = await this.allowedDeptIdsFor(user.id);
    if (allowed && allowed.length) {
      return {
        departmentId: { in: allowed },
        OR: [{ status: { not: 'draft' } }, { createdBy: user.id }],
      };
    }
    return {
      companyId: user.companyId,
      departmentId: user.departmentId ?? -1,
      OR: [{ status: { not: 'draft' } }, { createdBy: user.id }],
    };
  }

  async list(user: JwtUser, f: { box?: string; status?: string; companyId?: string; departmentId?: string; deptCode?: string; q?: string }) {
    const where: any = {};
    if (f.box === 'inbox') {
      if (user.role === 'owner' || user.role === 'md') {
        // MD and Owner are top authority — they see EVERY pending memo at any step
        // and can approve it directly.
        where.status = { in: ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'] };
      } else {
        where.currentApproverId = user.id;
        where.status = { in: ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'] };
      }
    } else if (f.box === 'sent') {
      where.createdBy = user.id;
    } else if (f.box === 'received') {
      // memos that were "ส่งปิดงาน" (forwarded to close) to THIS user's email
      const me = await this.prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      where.forwardedTo = { contains: (me?.email || '__no_recipient__').toLowerCase(), mode: 'insensitive' };
    } else {
      Object.assign(where, await this.visibilityScope(user));
    }
    if (f.status) where.status = f.status;
    if (f.companyId) where.companyId = parseInt(f.companyId, 10);
    if (f.departmentId) where.departmentId = parseInt(f.departmentId, 10);
    // Filter by department CODE (shared across companies) so one pick covers every
    // company's matching department — used by the report's "by department" filter.
    if (f.deptCode) where.department = { code: f.deptCode };
    if (f.q) {
      const search = [
        { subject: { contains: f.q, mode: 'insensitive' } },
        { detail: { contains: f.q, mode: 'insensitive' } },
        { memoNo: { contains: f.q, mode: 'insensitive' } },
      ];
      // keep the visibility OR (draft restriction) intact when combined with search
      if (where.OR) { where.AND = [{ OR: where.OR }, { OR: search }]; delete where.OR; }
      else where.OR = search;
    }
    const rows = await this.prisma.memo.findMany({ where, include: INCLUDE, orderBy: { createdAt: 'desc' } });
    return rows.map((m) => this.shape(m));
  }

  async getOne(user: JwtUser, id: number) {
    const memo = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    if (!memo) throw new NotFoundException('Memo not found');

    const allowedDepts = await this.allowedDeptIdsFor(user.id);
    const marcomId = await this.getMarcomId();
    const marcomMdCreators = marcomId && user.id === marcomId ? await this.getMdDirectCreatorIds() : [];
    let participant =
      memo.createdBy === user.id || memo.currentApproverId === user.id ||
      ['admin', 'executive', 'hrm', 'md', 'fc', 'owner'].includes(user.role) ||
      (!!marcomId && user.id === marcomId && !marcomMdCreators.includes(memo.createdBy) &&
        (memo.status !== 'draft' || memo.createdBy === user.id)) ||
      (!!allowedDepts && allowedDepts.includes(memo.departmentId) &&
        (memo.status !== 'draft' || memo.createdBy === user.id)) ||
      (['manager', 'staff'].includes(user.role) &&
        memo.companyId === user.companyId && memo.departmentId === user.departmentId &&
        (memo.status !== 'draft' || memo.createdBy === user.id));
    if (!participant && (memo as any).forwardedTo) {
      // a recipient of "ส่งปิดงาน" may open the memo
      const me = await this.prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      if (me?.email && String((memo as any).forwardedTo).toLowerCase().includes(me.email.toLowerCase())) participant = true;
    }
    if (!participant) {
      const ap = await this.prisma.approval.findFirst({ where: { memoId: id, approvedBy: user.id } });
      if (!ap) throw new ForbiddenException('Not allowed');
    }

    const approvals = await this.prisma.approval.findMany({
      where: { memoId: id },
      include: { approver: { select: { name: true, role: true } } },
      orderBy: { approvedAt: 'asc' },
    });
    const audit = await this.prisma.auditLog.findMany({ where: { memoId: id }, orderBy: { createdAt: 'asc' } });

    const exId = await this.getExclusiveApproverId();
    const shaped = this.shape(memo);
    const isMarcom = marcomId != null && user.id === marcomId;
    return {
      memo: shaped,
      approvals: approvals.map((a) => ({ ...a, approverName: a.approver.name, approverRole: a.approver.role })),
      audit,
      canApprove: this.canApprove(user, memo, exId),
      // นางสาวปวีณา (or an admin) may tick the "ตรวจแล้วโดยปวีณา" box — but not on an MD-direct memo.
      canReview: (user.role === 'admin' || isMarcom) && shaped.reviewEligible,
    };
  }

  async create(user: JwtUser, dto: CreateMemoDto) {
    const items = this.cleanItems(dto.items);
    const memo = await this.prisma.memo.create({
      data: {
        companyId: dto.companyId, departmentId: dto.departmentId,
        fromName: dto.fromName.trim(), subject: dto.subject.trim(),
        attachment: dto.attachment?.trim() || null, detail: dto.detail.trim(),
        createdBy: user.id, status: 'draft',
        ownerRequired: true, // new memos get the final Owner sign-off step (post-MD)
        vat: !!dto.vat,
        discount: Number(dto.discount) || 0,
        category: dto.category?.trim() || null,
        categoryNote: dto.categoryNote?.trim() || null,
        neededDate: dto.neededDate ? new Date(dto.neededDate) : null,
        expenseDate: dto.expenseDate ? new Date(dto.expenseDate) : null,
        backdateReason: dto.backdateReason?.trim() || null,
        items: { create: items },
      },
      include: INCLUDE,
    });
    await this.audit(memo.id, user.id, 'created', 'Draft created');
    return this.shape(memo);
  }

  async update(user: JwtUser, id: number, dto: UpdateMemoDto) {
    const memo = await this.prisma.memo.findUnique({ where: { id } });
    if (!memo) throw new NotFoundException('Memo not found');
    // The creator may edit. The CURRENT approver (e.g. the department head a memo is
    // waiting on) may also edit the details the department requested — in place — and
    // then approve, without the memo bouncing back to a draft.
    const isCreator = memo.createdBy === user.id;
    const isApproverEdit = !isCreator && memo.currentApproverId === user.id &&
      ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'].includes(memo.status);
    if (!isCreator && !isApproverEdit) throw new ForbiddenException('เฉพาะผู้สร้าง หรือผู้อนุมัติที่กำลังตรวจอยู่เท่านั้นที่แก้ไขได้');
    // Editable while a draft, at ANY pending approval step (incl. after the dept
    // head has approved and it is waiting for HR/MD), and after final approval —
    // INCLUDING after it has been closed (ส่งปิดงาน). Editing a memo that is still
    // in the approval flow sends it back to draft to re-enter approval (below).
    if (!['draft', 'pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive', 'approved'].includes(memo.status))
      throw new BadRequestException('แก้ไขไม่ได้ในสถานะนี้');

    // Compare the approval base BEFORE vs AFTER this edit.
    const oldNet = await this.memoTotal(this.prisma, id);
    const newItems = dto.items !== undefined ? this.cleanItems(dto.items) : null;
    const newDiscount = dto.discount !== undefined ? (Number(dto.discount) || 0) : (Number((memo as any).discount) || 0);
    let newNet: number;
    if (newItems) {
      newNet = Math.max(0, newItems.reduce((s: number, it: any) => s + Math.max(0, (Number(it.qty) || 0) * (Number(it.unitPrice) || 0) - (Number(it.discount) || 0)), 0) - newDiscount);
    } else {
      const cur = await this.prisma.memoItem.findMany({ where: { memoId: id }, select: { qty: true, unitPrice: true, discount: true } });
      newNet = Math.max(0, cur.reduce((s: number, it: any) => s + Math.max(0, (Number(it.qty) || 0) * (Number(it.unitPrice) || 0) - (Number(it.discount) || 0)), 0) - newDiscount);
    }
    const increased = newNet > oldNet + 0.005;
    const editNote = dto.editNote?.trim() || '';

    // Decide whether this edit forces a NEW approval round:
    //  - approved memo + total INCREASED → must re-approve, note REQUIRED.
    //  - approved memo + total same/decreased → keep the existing approval; the
    //    creator can just re-send the close. No note required.
    //  - a memo still in the approval flow (pending) → editing sends it back to
    //    draft so it re-enters approval.
    let resetToDraft = false;
    if (memo.status === 'approved') {
      if (increased) {
        if (!editNote) throw new BadRequestException('EDIT_NOTE_REQUIRED_INCREASE');
        resetToDraft = true;
      }
    } else if (memo.status !== 'draft') {
      // A pending memo edited by the CREATOR goes back to draft to re-enter approval.
      // The current APPROVER, though, edits it IN PLACE — it stays at their step so
      // they can correct the details and approve in one go.
      if (!isApproverEdit) resetToDraft = true;
    }
    if (resetToDraft) {
      await this.prisma.approval.deleteMany({ where: { memoId: id } });
    }
    const updated = await this.prisma.memo.update({
      where: { id },
      data: {
        ...(resetToDraft ? { status: 'draft' as any, currentApproverId: null, submittedAt: null, closedAt: null, forwardedAt: null, forwardedTo: null, reminderCount: 0, lastReminderAt: null, escalatedAt: null } : {}),
        editNote: dto.editNote !== undefined ? (editNote || null) : (memo as any).editNote,
        companyId: dto.companyId ?? memo.companyId,
        departmentId: dto.departmentId ?? memo.departmentId,
        fromName: dto.fromName ?? memo.fromName,
        subject: dto.subject ?? memo.subject,
        attachment: dto.attachment ?? memo.attachment,
        detail: dto.detail ?? memo.detail,
        vat: dto.vat ?? memo.vat,
        discount: dto.discount !== undefined ? (Number(dto.discount) || 0) : (memo as any).discount,
        category: dto.category ?? memo.category,
        categoryNote: dto.categoryNote !== undefined ? (dto.categoryNote?.trim() || null) : memo.categoryNote,
        neededDate: dto.neededDate !== undefined ? (dto.neededDate ? new Date(dto.neededDate) : null) : memo.neededDate,
        expenseDate: dto.expenseDate !== undefined ? (dto.expenseDate ? new Date(dto.expenseDate) : null) : (memo as any).expenseDate,
        backdateReason: dto.backdateReason !== undefined ? (dto.backdateReason?.trim() || null) : (memo as any).backdateReason,
        ...(dto.items !== undefined
          ? { items: { deleteMany: {}, create: this.cleanItems(dto.items) } }
          : {}),
      },
      include: INCLUDE,
    });
    await this.audit(id, user.id, isApproverEdit ? 'edited_by_approver' : 'edited',
      resetToDraft ? `แก้ไข (ยอดเพิ่ม) — ต้องส่งอนุมัติใหม่${editNote ? ' · ' + editNote : ''}`
        : isApproverEdit ? `ผู้อนุมัติแก้ไขรายละเอียดที่แผนกขอมา${editNote ? ' · ' + editNote : ''}`
        : (editNote ? `แก้ไข (ยอดเท่าเดิม/ลด) · ${editNote}` : 'Draft updated'));
    return this.shape(updated);
  }

  async remove(user: JwtUser, id: number) {
    const memo = await this.prisma.memo.findUnique({ where: { id } });
    if (!memo) throw new NotFoundException('Memo not found');
    // The creator may delete their own memo (e.g. a keying mistake), any status.
    // Admin may delete any memo. No one else can.
    if (memo.createdBy !== user.id && user.role !== 'admin') {
      throw new ForbiddenException('เฉพาะผู้สร้างหรือผู้ดูแลระบบเท่านั้นที่ลบได้');
    }
    // Keep the memo's audit trail for the admin log: detach it from the memo (so the
    // delete can't be blocked) and tag each entry with the memo number.
    const label = memo.memoNo || `ฉบับร่าง #${id}`;
    const tag = `[${label}] `;
    await this.prisma.$transaction([
      this.prisma.approval.deleteMany({ where: { memoId: id } }),
      this.prisma.memoItem.deleteMany({ where: { memoId: id } }),
      this.prisma.attachment.deleteMany({ where: { memoId: id } }),
      this.prisma.$executeRaw`UPDATE audit_log SET detail = CONCAT(${tag}::text, COALESCE(detail, '')), memo_id = NULL WHERE memo_id = ${id}`,
      this.prisma.memo.delete({ where: { id } }),
    ]);
    await this.audit(null, user.id, 'memo_deleted', `${label} — ${memo.subject}`);
    return { ok: true };
  }

  /** Active users the creator may choose as an approver (everyone but themselves). */
  async approvers(user: JwtUser) {
    const users = await this.prisma.user.findMany({
      where: { active: true, id: { not: user.id } },
      orderBy: [{ companyId: 'asc' }, { departmentId: 'asc' }, { name: 'asc' }],
      select: {
        id: true, name: true, role: true,
        company: { select: { code: true } },
        department: { select: { code: true, name: true } },
      },
    });
    return users.map((u) => ({
      id: u.id, name: u.name, role: u.role,
      companyCode: u.company?.code ?? null,
      deptCode: u.department?.code ?? null,
      deptName: u.department?.name ?? null,
    }));
  }

  /**
   * Submit a draft. The running number is generated ATOMICALLY by the
   * next_memo_no() DB function (INSERT ... ON CONFLICT DO UPDATE RETURNING),
   * executed inside a single interactive transaction.
   */
  async submit(user: JwtUser, id: number, approverId?: number) {
    const result = await this.prisma.$transaction(async (tx) => {
      const memo = await tx.memo.findUnique({ where: { id } });
      if (!memo) throw new NotFoundException('Memo not found');
      if (memo.createdBy !== user.id) throw new ForbiddenException('Not owner');
      if (memo.status !== 'draft') throw new BadRequestException('Memo is not a draft');

      // Resolve the FIRST approver. NEVER auto-guess (except the salary rule below):
      //  1) the per-user "ผู้อนุมัติขั้นแรก" (managerId) configured in the backend, or
      //  2) an approver the creator explicitly picked when submitting.
      // If neither exists, ask the creator to choose (frontend catches CHOOSE_APPROVER).
      // All categories go to the FIRST approver first (department head). HR-type
      // categories (salary/allowance/fuel/island) are then routed to HR — not the
      // MD — at the approve() step (see HR_APPROVAL_CATS).
      let approver: number | null = null;
      let firstStatus: 'pending_manager' | 'pending_hrmd' | 'pending_executive' = 'pending_manager';
      const creator = await tx.user.findUnique({ where: { id: user.id }, select: { email: true, managerId: true, role: true } });
      // These creators' memos skip the department head and go STRAIGHT to the MD for
      // direct approval (MD's sign-off finalizes). Checked FIRST so an MD-signed
      // department head is NOT swept into the Owner rule below.
      const DIRECT_MD_EMAILS = ['digital.mkt@loveandaman.com', 'asst_marcom@loveandaman.com', 'bd@loveandaman.com'];
      // Explicit extras that go STRAIGHT to the Owner even though they are not a
      // department head (pakorn is the SA head).
      const DIRECT_OWNER_EMAILS = ['pakorn@loveandaman.com'];
      // The content creator (แผนก Content) is approved by นางสาวปวีณา (marcom@), not the Owner.
      const CONTENT_CREATOR_EMAIL = 'contentcreator@loveandaman.com';
      const emailLc = (creator?.email || '').toLowerCase();
      // Department heads (role 'manager') have the Owner as their approver — their memos
      // skip the whole department-head / HR / MD chain and go straight to the Owner —
      // except the few MD-signed ones above, which keep their existing route.
      const ownerDirect =
        DIRECT_OWNER_EMAILS.includes(emailLc) ||
        (creator?.role === 'manager' && !DIRECT_MD_EMAILS.includes(emailLc));
      if (emailLc === CONTENT_CREATOR_EMAIL) {
        const marcom = await tx.user.findFirst({ where: { email: this.MARCOM_EMAIL, active: true }, orderBy: { id: 'asc' }, select: { id: true } });
        if (marcom && marcom.id !== user.id) { approver = marcom.id; firstStatus = 'pending_manager'; }
      } else if (DIRECT_MD_EMAILS.includes(emailLc)) {
        const md = await tx.user.findFirst({ where: { role: 'md', active: true }, orderBy: { id: 'asc' }, select: { id: true } });
        if (md && md.id !== user.id) { approver = md.id; firstStatus = 'pending_manager'; }
      } else if (ownerDirect) {
        // A department head (role 'manager') whose configured หัวหน้างาน is ANOTHER
        // department head (also 'manager', e.g. the pier / RSV heads under นายอานนท์)
        // is approved by that supervisor — not the Owner. Everyone else → Owner.
        let head: { id: number } | null = null;
        if (creator?.role === 'manager' && creator.managerId && creator.managerId !== user.id && !DIRECT_OWNER_EMAILS.includes(emailLc)) {
          head = await tx.user.findFirst({ where: { id: creator.managerId, active: true, role: 'manager' as any }, select: { id: true } });
        }
        if (head) {
          approver = head.id; firstStatus = 'pending_manager';
        } else {
          const owner = await tx.user.findFirst({ where: { role: 'owner', active: true }, orderBy: { id: 'asc' }, select: { id: true } });
          if (owner && owner.id !== user.id) { approver = owner.id; firstStatus = 'pending_executive'; }
        }
      }
      if (!approver && creator?.managerId && creator.managerId !== user.id) {
        const m = await tx.user.findFirst({ where: { id: creator.managerId, active: true }, select: { id: true } });
        if (m) approver = m.id;
      }
      if (!approver && approverId) {
        const chosen = await tx.user.findFirst({ where: { id: approverId, active: true }, select: { id: true } });
        if (!chosen) throw new BadRequestException('ผู้อนุมัติที่เลือกไม่ถูกต้องหรือถูกปิดใช้งาน');
        if (chosen.id === user.id) throw new BadRequestException('เลือกตัวเองเป็นผู้อนุมัติไม่ได้');
        approver = chosen.id;
      }
      if (!approver) throw new BadRequestException('CHOOSE_APPROVER');

      let memoNo = memo.memoNo;
      if (!memoNo) {
        // Format: No.<COMPANY>-<DEPT>-<YEAR>-<MONTH>-<SEQ>  (running number is
        // atomic per company + month; department code makes the number readable).
        const r = await tx.$queryRaw<{ seq: number; yr: number; mo: number; ccode: string | null; dcode: string | null }[]>`
          WITH ins AS (
            INSERT INTO memo_running (company_id, year, month, last_number)
            VALUES (${memo.companyId}, EXTRACT(YEAR FROM now())::int, EXTRACT(MONTH FROM now())::int, 1)
            ON CONFLICT (company_id, year, month)
            DO UPDATE SET last_number = memo_running.last_number + 1
            RETURNING last_number, year, month
          )
          SELECT ins.last_number AS seq, ins.year AS yr, ins.month AS mo,
                 (SELECT code FROM companies WHERE id = ${memo.companyId}) AS ccode,
                 (SELECT code FROM departments WHERE id = ${memo.departmentId}) AS dcode
          FROM ins`;
        const row = r[0];
        const pad = (n: number, w: number) => String(n).padStart(w, '0');
        memoNo = `No.${row.ccode || 'CO'}-${row.dcode || 'GEN'}-${pad(row.yr, 4)}-${pad(row.mo, 2)}-${pad(row.seq, 3)}`;
      }
      // Backdated-request control: if the expense (receipt) date is more than 24h
      // before submission, flag it and REQUIRE the reason for the delay.
      const now = new Date();
      const exp = (memo as any).expenseDate ? new Date((memo as any).expenseDate) : null;
      const backdated = !!exp && (now.getTime() - exp.getTime()) > 24 * 60 * 60 * 1000;
      if (backdated && !((memo as any).backdateReason && String((memo as any).backdateReason).trim())) {
        throw new BadRequestException('BACKDATE_REASON_REQUIRED');
      }
      // "อื่นๆ" (other) requires the note that spells out the document type.
      if ((memo as any).category === 'other' && !String((memo as any).categoryNote ?? '').trim()) {
        throw new BadRequestException('CATEGORY_NOTE_REQUIRED');
      }
      const data: any = { memoNo, status: firstStatus, currentApproverId: approver, submittedAt: now, backdated };
      const detail = `Assigned ${memoNo}, routed to first approver #${approver}${backdated ? ' (ย้อนหลัง)' : ''}`;

      const updated = await tx.memo.update({ where: { id }, data, include: INCLUDE });
      await tx.auditLog.create({ data: { memoId: id, userId: user.id, action: 'submitted', detail } });
      return this.shape(updated);
    });
    // notify (after commit, never blocks the flow)
    try {
      if (result.status === 'approved') {
        await this.mail.notifyCreator(result, 'approved');
        await this.mail.notifyFcAcknowledge(result);
      } else {
        await this.mail.notifyPendingApprover(result);
      }
    } catch { /* noop */ }
    return result;
  }

  async approve(user: JwtUser, id: number, comment?: string, next?: string, excludedItemIds?: number[]) {
    const exId = await this.getExclusiveApproverId();
    const result = await this.prisma.$transaction(async (tx) => {
      const memo = await tx.memo.findUnique({ where: { id } });
      if (!memo) throw new NotFoundException('Memo not found');
      if (!this.canApprove(user, memo, exId)) throw new ForbiddenException('Cannot approve at current step');

      // Per-item approval (MD / Owner only): mark the chosen lines "ไม่อนุมัติ".
      // They stay on the memo (struck-through) but don't count toward the total.
      if ((user.role === 'md' || user.role === 'owner') && Array.isArray(excludedItemIds)) {
        const all = await tx.memoItem.findMany({ where: { memoId: id }, select: { id: true } });
        const allIds = all.map((x) => x.id);
        const excl = excludedItemIds.filter((x) => allIds.includes(Number(x))).map(Number);
        if (allIds.length > 0 && excl.length >= allIds.length)
          throw new BadRequestException('ไม่สามารถไม่อนุมัติทุกรายการได้ — หากต้องการปฏิเสธทั้งฉบับให้กด "ไม่อนุมัติ"');
        await tx.memoItem.updateMany({ where: { memoId: id }, data: { excluded: false } as any });
        if (excl.length) await tx.memoItem.updateMany({ where: { memoId: id, id: { in: excl } }, data: { excluded: true } as any });
      }

      const step = memo.status === 'pending_manager' ? 'manager'
        : memo.status === 'pending_hrmd' ? user.role
        : memo.status === 'pending_executive' ? user.role
        : memo.status === 'pending_fc' ? 'fc' : 'executive';
      await tx.approval.create({ data: { memoId: id, step, approvedBy: user.id, status: 'approve', comment: comment ?? null } });

      const finalize = () => ({ status: 'approved' as any, currentApproverId: null, closedAt: new Date() });
      // Route to the FINAL executive step. The OWNER is the primary approver (gets the
      // e-mail + reminders); the MD is the backup — still able to approve, but not
      // e-mailed. currentApproverId = the Owner so reminders go to the Owner only.
      const routeExec = async () => {
        const md = (await this.pickByRole('md', memo.companyId, user.id)) ?? (await this.pickByRole('md', undefined, user.id));
        const owner = (await this.pickByRole('owner', memo.companyId, user.id)) ?? (await this.pickByRole('owner', undefined, user.id));
        const primary = owner ?? md;
        return primary
          ? { status: 'pending_executive' as any, currentApproverId: primary, reminderCount: 0, lastReminderAt: null, escalatedAt: null }
          : finalize();
      };

      // After the department head (or HR) signs off, the memo normally CLOSES
      // (ปิดงานได้เลย). Two cases still need the Owner's final sign-off: a BACKDATED
      // request (เบิกย้อนหลัง), or a สำรองจ่าย (advance) whose total is over 2,000.
      const execIfNeeded = async () => {
        const total = await this.memoTotal(tx, id);
        const needsOwner = !!(memo as any).backdated || ((memo as any).category === 'advance' && total > 2000);
        return needsOwner ? await routeExec() : finalize();
      };

      let data: any; let action = 'approved';
      if (exId != null && user.id === exId) {
        // นายอานนท์ (rm@) is the exclusive approver — his sign-off CLOSES the memo
        // directly (อนุมัติสมบูรณ์ → ปิดงานได้เลย), no MD/Owner step. MD/Owner are
        // notified for their records and can view the full history (view-only before,
        // not blocking the close).
        data = finalize(); action = 'approved_rm_final';
      } else if (user.role === 'md' || user.role === 'owner') {
        // MD and Owner are top authority (equal) — approving at ANY step finalizes.
        data = finalize(); action = `approved_${user.role}_final`;
      } else if (memo.status === 'pending_manager') {
        // Department-head approval CLOSES the memo (ปิดงานได้เลย) — EXCEPT HR-type
        // categories (salary/allowance/fuel/island) which go to HR first, and the
        // backdated / advance-over-2,000 cases handled by execIfNeeded (→ Owner).
        if (this.HR_APPROVAL_CATS.includes((memo as any).category)) {
          const hr = (await this.pickByRole('hrm', memo.companyId, user.id)) ?? (await this.pickByRole('hrm', undefined, user.id));
          if (hr) { data = { status: 'pending_hrmd', currentApproverId: hr, reminderCount: 0, lastReminderAt: null, escalatedAt: null }; action = 'approved_manager_to_hr'; }
          else { data = await execIfNeeded(); action = data.status === 'pending_executive' ? 'approved_manager_to_exec' : 'approved_manager_final'; }
        } else {
          data = await execIfNeeded(); action = data.status === 'pending_executive' ? 'approved_manager_to_exec' : 'approved_manager_final';
        }
      } else if (memo.status === 'pending_hrmd') {
        // HR approved — close, unless it is a backdated request (→ Owner).
        data = await execIfNeeded(); action = data.status === 'pending_executive' ? 'approved_hr_to_exec' : `approved_${user.role}_final`;
      } else {
        data = finalize(); action = 'approved_final';
      }
      data.onHold = false; // any decision clears a prior "on hold" mark
      const updated = await tx.memo.update({ where: { id }, data, include: INCLUDE });
      await tx.auditLog.create({ data: { memoId: id, userId: user.id, action, detail: comment ?? null } });
      return this.shape(updated);
    });
    // notify — FIRE-AND-FORGET so a slow / over-quota mail provider can never
    // block or fail the approval response (the request returns immediately).
    const rmFinalized = exId != null && user.id === exId && result.status === 'approved';
    void (async () => {
      try {
        if (result.status === 'approved') {
          await this.mail.notifyCreator(result, 'approved');
          await this.mail.notifyFcAcknowledge(result); // FC receives it for acknowledgement only
          if (rmFinalized) { try { await this.mail.notifyExecAcknowledge(result); } catch { /* noop */ } } // MD/Owner informed for the record (FYI)
        } else if (result.status === 'pending_executive') {
          await this.mail.notifyExecApprovers(result); // MD + Owner notified together
        } else {
          await this.mail.notifyPendingApprover(result);
        }
      } catch { /* noop */ }
    })();
    return result;
  }

  /** นางสาวปวีณา (marcom@) ticks / unticks the "ตรวจแล้วโดยปวีณา" review box. */
  async setReviewed(user: JwtUser, id: number, reviewed: boolean) {
    const marcomId = await this.getMarcomId();
    if (!(user.role === 'admin' || (marcomId != null && user.id === marcomId)))
      throw new ForbiddenException('เฉพาะ นางสาวปวีณา ฤทธยานนท์ เท่านั้นที่ตรวจได้');
    const memo = await this.prisma.memo.findUnique({ where: { id } });
    if (!memo) throw new NotFoundException('Memo not found');
    const mdCreators = await this.getMdDirectCreatorIds();
    if (mdCreators.includes(memo.createdBy))
      throw new BadRequestException('เมโมที่ส่งอนุมัติไปที่ MD ไม่ต้องตรวจ');
    // Once confirmed, the review cannot be removed.
    if ((memo as any).reviewedByMarcom && !reviewed)
      throw new BadRequestException('ยืนยันการตรวจแล้ว ไม่สามารถเอาออกได้');
    const updated = await this.prisma.memo.update({
      where: { id },
      data: { reviewedByMarcom: reviewed, reviewedByMarcomAt: reviewed ? new Date() : null } as any,
      include: INCLUDE,
    });
    await this.audit(id, user.id, reviewed ? 'reviewed_by_marcom' : 'unreviewed_by_marcom',
      reviewed ? 'ตรวจแล้วโดย นางสาวปวีณา ฤทธยานนท์' : 'ยกเลิกการตรวจ');
    return this.shape(updated);
  }

  /**
   * Approve several memos at once. Each memo is approved only if this user may
   * approve it at its current step (same rules as a single approve); the rest are
   * skipped. Returns the ids approved and the ids skipped.
   */
  async bulkApprove(user: JwtUser, ids: number[], comment?: string) {
    const unique = Array.from(new Set((ids || []).map(Number).filter((n) => Number.isFinite(n))));
    const approved: number[] = []; const skipped: number[] = [];
    for (const id of unique) {
      try { await this.approve(user, id, comment); approved.push(id); }
      catch { skipped.push(id); }
    }
    return { approved, skipped };
  }

  /**
   * Final step: the creator forwards the approved memo (PDF + attachments)
   * to one or more archive mailboxes, which closes the job.
   */
  /**
   * Generate the "ใบรับรองแทนใบเสร็จรับเงิน" from the posted form, SAVE it as a
   * PDF attachment on the memo, and (if the memo was already closed) re-send the
   * close to the same recipients — threaded into the original e-mail.
   */
  async saveSubstitute(user: JwtUser, id: number, dto: any) {
    const memo = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    if (!memo) throw new NotFoundException('Memo not found');
    if (memo.createdBy !== user.id && user.role !== 'admin') throw new ForbiddenException('เฉพาะผู้สร้างเท่านั้น');
    const shaped = this.shape(memo);
    const pdf = await this.pdf.renderSubstitute({ memo: shaped, ...dto });
    const safe = String(shaped.memoNo || `memo-${id}`).replace(/[\\/:*?"<>|\r\n\t]+/g, '_');
    await this.prisma.attachment.create({
      data: {
        memoId: id,
        filename: `ใบรับรองแทนใบเสร็จรับเงิน-${safe}.pdf`,
        mimeType: 'application/pdf',
        size: pdf.length,
        data: pdf,
        uploadedBy: user.id,
      },
    });
    await this.audit(id, user.id, 'substitute_saved', 'บันทึกใบรับรองแทนใบเสร็จเข้าเอกสาร');
    // Re-send the close to whoever it was already forwarded to (threaded), so the
    // recipients get the new attachment. Skip if it was never closed.
    let forwarded = false;
    const already = String((memo as any).forwardedTo || '').split(',').map((r) => r.trim().toLowerCase()).filter(Boolean);
    if (dto.forward !== false && already.length && memo.status === 'approved') {
      try { await this.forward(user, id, already); forwarded = true; } catch { /* noop */ }
    }
    const updated = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    return { ...this.shape(updated), substituteSaved: true, forwarded };
  }

  async forward(user: JwtUser, id: number, recipients: string[]) {
    const memo = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    if (!memo) throw new NotFoundException('Memo not found');
    // Accounting mailbox depends on the company: ANDAMAN SUNDAY closes to its own
    // domain; HR / purchasing stay on loveandaman.com for every company.
    const acEmail = (memo as any).company?.code === 'ANDAMAN' ? 'ac@andamansunday.com' : 'ac@loveandaman.com';
    const ALLOWED = [acEmail, 'hr@loveandaman.com', 'apm@loveandaman.com'];
    if (memo.createdBy !== user.id && !['admin', 'md', 'owner'].includes(user.role)) throw new ForbiddenException('เฉพาะผู้สร้าง หรือผู้บริหาร/แอดมิน เท่านั้นที่ส่งปิดงานได้');
    if (memo.status !== 'approved') throw new BadRequestException('ต้องอนุมัติสมบูรณ์ก่อนจึงจะส่งปิดงานได้');
    // Budget memos may be closed on the FIRST round without the actual amount —
    // the actual is reconciled later (see settle(), which works post-close too).
    // Re-forwarding is allowed: a memo may be closed to more recipients later.
    // We only mail the NEW recipients (never re-send to ones already notified).
    const already = new Set(
      String((memo as any).forwardedTo || '')
        .split(',')
        .map((r) => r.trim().toLowerCase())
        .filter(Boolean),
    );
    // Allow re-sending to a recipient who was already notified — after recording
    // the ACTUAL usage the creator must be able to send the finalized/updated
    // document to the same mailboxes. It threads into the original e-mail (see
    // mail.service), so it's a follow-up, not a new e-mail.
    // Normalise any "ac@…" the client sent to THIS company's accounting mailbox,
    // so an old/generic ac@loveandaman.com still routes to ac@andamansunday.com.
    const to = Array.from(new Set(
      (recipients || []).map((r) => {
        const e = String(r).trim().toLowerCase();
        return e.startsWith('ac@') ? acEmail : e;
      }),
    )).filter((r) => ALLOWED.includes(r));
    if (!to.length) throw new BadRequestException('กรุณาเลือกปลายทางอย่างน้อย 1 ที่');

    const shaped = this.shape(memo);
    const approvals = await this.prisma.approval.findMany({
      where: { memoId: id }, include: { approver: { select: { name: true, role: true } } }, orderBy: { approvedAt: 'asc' },
    });
    const pdf = await this.pdf.render({ memo: shaped, approvals: approvals.map((a) => ({ ...a, approverName: a.approver.name, approverRole: a.approver.role })) });
    const files = await this.prisma.attachment.findMany({ where: { memoId: id } });

    // Keep e-mail attachment names safe for the mail API, and don't let a huge
    // file cause the whole message (incl. other attachments) to be rejected —
    // oversized files are listed instead and downloaded from the system.
    const safeName = (name: string) => (String(name || 'file').replace(/[\\/:*?"<>|\r\n\t]+/g, '_').replace(/\s+/g, ' ').trim() || 'file');
    const EMAIL_MAX = 7 * 1024 * 1024; // per-file cap for e-mail attachments
    const attachments: { filename: string; mimeType: string; base64: string }[] = [
      { filename: `${safeName(shaped.memoNo || 'memo')}.pdf`, mimeType: 'application/pdf', base64: pdf.toString('base64') },
    ];
    const skipped: string[] = [];
    for (const f of files) {
      const buf = Buffer.from(f.data as any);
      if (buf.length > EMAIL_MAX) { skipped.push(f.filename); continue; }
      attachments.push({ filename: safeName(f.filename), mimeType: f.mimeType || 'application/octet-stream', base64: buf.toString('base64') });
    }

    const creator = await this.prisma.user.findUnique({ where: { id: memo.createdBy }, select: { email: true } });
    const cc = creator?.email ? [creator.email] : [];
    await this.mail.sendMemoForward(to, shaped, attachments, cc, skipped);
    const allRecipients = Array.from(new Set([...already, ...to]));
    const updated = await this.prisma.memo.update({
      where: { id }, data: { forwardedAt: new Date(), forwardedTo: allRecipients.join(', ') }, include: INCLUDE,
    });
    await this.audit(id, user.id, 'forwarded', `ส่งปิดงานถึง: ${to.join(', ')}`);
    return this.shape(updated);
  }

  /**
   * Cancel an already-APPROVED memo. Only the creator or an admin may cancel.
   * Sends a cancellation notice REPLIED into the original e-mail thread so the
   * recipients who received the closed memo know it is void.
   */
  async cancel(user: JwtUser, id: number, reason?: string) {
    const memo = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    if (!memo) throw new NotFoundException('Memo not found');
    if (memo.createdBy !== user.id && user.role !== 'admin')
      throw new ForbiddenException('เฉพาะผู้สร้างหรือแอดมินเท่านั้นที่ยกเลิกได้');
    if (memo.status !== 'approved')
      throw new BadRequestException('ยกเลิกได้เฉพาะเอกสารที่อนุมัติแล้วเท่านั้น');
    const rsn = (reason || '').trim();
    const updated = await this.prisma.memo.update({
      where: { id },
      data: { status: 'cancelled' as any, currentApproverId: null, onHold: false, editNote: rsn || (memo as any).editNote },
      include: INCLUDE,
    });
    await this.audit(id, user.id, 'cancelled', rsn || 'ยกเลิกเอกสารที่อนุมัติแล้ว');
    // Reply into the original thread: recipients it was closed to (if any),
    // otherwise the creator. Always CC the creator.
    try {
      const shaped = this.shape(updated);
      const closedTo = String((memo as any).forwardedTo || '').split(',').map((r) => r.trim().toLowerCase()).filter(Boolean);
      const creator = await this.prisma.user.findUnique({ where: { id: memo.createdBy }, select: { email: true } });
      if (closedTo.length) {
        await this.mail.sendMemoCancelled(closedTo, shaped, rsn, creator?.email ? [creator.email] : []);
      } else if (creator?.email) {
        await this.mail.sendMemoCancelled([creator.email], shaped, rsn);
      }
    } catch { /* noop */ }
    return this.shape(updated);
  }

  /**
   * Executive status override: MD / Owner may change the status of an
   * already-APPROVED memo — undo the approval (back to the executive step),
   * reject it, or send it back to the creator as a draft for editing.
   */
  async overrideStatus(user: JwtUser, id: number, to: 'pending' | 'rejected' | 'draft', reason?: string) {
    if (user.role !== 'md' && user.role !== 'owner')
      throw new ForbiddenException('เฉพาะผู้บริหาร (MD / Owner) เท่านั้นที่แก้สถานะเอกสารที่อนุมัติแล้วได้');
    if (!['pending', 'rejected', 'draft'].includes(to))
      throw new BadRequestException('สถานะปลายทางไม่ถูกต้อง');
    const rsn = (reason || '').trim();
    if (to === 'rejected' && !rsn)
      throw new BadRequestException('กรุณาระบุเหตุผลในการเปลี่ยนเป็น "ไม่อนุมัติ"');

    const result = await this.prisma.$transaction(async (tx) => {
      const memo = await tx.memo.findUnique({ where: { id } });
      if (!memo) throw new NotFoundException('Memo not found');
      // Revive (→ pending) and send-back (→ draft) also work on a REJECTED memo,
      // so a memo rejected by mistake can be brought back. Changing to 'rejected'
      // only makes sense from an approved memo.
      const allowedFrom = to === 'rejected' ? ['approved'] : ['approved', 'rejected'];
      if (!allowedFrom.includes(memo.status as any))
        throw new BadRequestException(to === 'rejected'
          ? 'เปลี่ยนเป็นไม่อนุมัติได้เฉพาะเอกสารที่อนุมัติแล้ว'
          : 'นำกลับมาพิจารณาใหม่ได้เฉพาะเอกสารที่อนุมัติแล้วหรือไม่อนุมัติเท่านั้น');

      if (to === 'pending') {
        // Undo the approval / revive a rejection → back to the executive step.
        // Remove the final exec-level signatures and any rejection record so
        // MD/Owner can decide again from a clean slate.
        await tx.approval.deleteMany({ where: { memoId: id, OR: [{ step: { in: ['md', 'owner', 'executive'] as any } }, { status: 'reject' }] } });
        const md = (await this.pickByRole('md', memo.companyId)) ?? (await this.pickByRole('md'));
        const owner = (await this.pickByRole('owner', memo.companyId)) ?? (await this.pickByRole('owner'));
        const primary = md ?? owner ?? user.id;
        const updated = await tx.memo.update({
          where: { id },
          data: {
            status: 'pending_executive' as any, currentApproverId: primary,
            closedAt: null, forwardedAt: null, forwardedTo: null, onHold: false,
            ownerApprovedAt: null, ownerApprovedById: null, ownerApprovedName: null,
            reminderCount: 0, lastReminderAt: null, escalatedAt: null,
          } as any,
          include: INCLUDE,
        });
        await tx.auditLog.create({ data: { memoId: id, userId: user.id, action: `status_override_pending_${user.role}`, detail: rsn || 'ยกเลิกการอนุมัติ → กลับไปรออนุมัติ' } });
        return this.shape(updated);
      }

      if (to === 'rejected') {
        await tx.approval.create({ data: { memoId: id, step: 'executive', approvedBy: user.id, status: 'reject', comment: rsn } });
        const updated = await tx.memo.update({
          where: { id }, data: { status: 'rejected' as any, currentApproverId: null, closedAt: new Date(), onHold: false, editNote: rsn } as any, include: INCLUDE,
        });
        await tx.auditLog.create({ data: { memoId: id, userId: user.id, action: `status_override_rejected_${user.role}`, detail: rsn } });
        return this.shape(updated);
      }

      // to === 'draft' — send back to the creator to edit and resubmit. Clear all
      // approvals and signatures so the document starts the flow fresh.
      await tx.approval.deleteMany({ where: { memoId: id } });
      const updated = await tx.memo.update({
        where: { id },
        data: {
          status: 'draft' as any, currentApproverId: null, submittedAt: null,
          closedAt: null, forwardedAt: null, forwardedTo: null, onHold: false,
          ownerApprovedAt: null, ownerApprovedById: null, ownerApprovedName: null,
          reminderCount: 0, lastReminderAt: null, escalatedAt: null,
          editNote: rsn || (memo as any).editNote,
        } as any,
        include: INCLUDE,
      });
      await tx.auditLog.create({ data: { memoId: id, userId: user.id, action: `status_override_draft_${user.role}`, detail: rsn || 'ส่งกลับเป็นฉบับร่าง' } });
      return this.shape(updated);
    });

    // notify (fire-and-forget)
    void (async () => {
      try {
        if (to === 'rejected') await this.mail.notifyCreator(result, 'rejected', rsn);
        else if (to === 'pending') await this.mail.notifyExecApprovers(result);
      } catch { /* noop */ }
    })();
    return result;
  }

  /**
   * Owner (ผู้บริหาร/Owner) — the FINAL sign-off after the MD. This does NOT block
   * closing: a memo is already approved & closeable once the MD signs; the Owner
   * simply adds the final signature afterward. Applies to new memos only
   * (ownerRequired is set at creation).
   */
  async ownerApprove(user: JwtUser, id: number, comment?: string) {
    const memo = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    if (!memo) throw new NotFoundException('Memo not found');
    if (user.role !== 'owner' && user.role !== 'admin')
      throw new ForbiddenException('เฉพาะผู้บริหาร/Owner เท่านั้นที่อนุมัติขั้นนี้ได้');
    if (memo.status !== 'approved')
      throw new BadRequestException('ต้องอนุมัติครบ (ถึง MD) ก่อน จึงจะให้ Owner ลงนามได้');
    if (!(memo as any).ownerRequired)
      throw new BadRequestException('เอกสารนี้ไม่ต้องผ่านการลงนามของ Owner');
    if ((memo as any).ownerApprovedAt)
      throw new BadRequestException('Owner ลงนามแล้ว');
    const signer = await this.prisma.user.findUnique({ where: { id: user.id }, select: { name: true } });
    await this.prisma.approval.create({ data: { memoId: id, step: 'owner', approvedBy: user.id, status: 'approve', comment: comment?.trim() || null } });
    const updated = await this.prisma.memo.update({
      where: { id },
      data: { ownerApprovedAt: new Date(), ownerApprovedById: user.id, ownerApprovedName: signer?.name ?? null },
      include: INCLUDE,
    });
    await this.audit(id, user.id, 'owner_approved', comment?.trim() || 'ลงนามโดยผู้บริหาร/Owner');
    try { await this.mail.notifyCreator(this.shape(updated), 'approved'); } catch { /* noop */ }
    return this.shape(updated);
  }

  /**
   * Record the ACTUAL amount used for a budget-estimate memo (ประเภทงบประมาณการ)
   * after it has been approved. The system reconciles against the approved
   * estimate automatically:
   *   - actual ≤ estimate  → stays approved; the difference is a refund (คืนเงิน).
   *   - actual > estimate  → the excess must be approved: the memo is routed back
   *                          to the MD/HRM for a quick "approve the over-budget"
   *                          before it can be closed.
   */
  async settle(user: JwtUser, id: number, actualAmount?: number, actualItems?: any[]) {
    const memo = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    if (!memo) throw new NotFoundException('Memo not found');
    if (memo.createdBy !== user.id && user.role !== 'admin') throw new ForbiddenException('เฉพาะผู้สร้างเท่านั้นที่กรอกยอดใช้จริงได้');
    if (!['budget', 'advance'].includes(memo.category ?? '')) throw new BadRequestException('กรอกยอดใช้จริงได้เฉพาะประเภทงบประมาณการ / เบิกเงินสำรองจ่าย');
    // Allowed after approval AND after close (reconcile the actual amount later).
    if (memo.status !== 'approved') throw new BadRequestException('ต้องอนุมัติก่อนจึงจะกรอกยอดใช้จริงได้');

    // Actual usage may be entered as line items — the total is their sum.
    const items = this.cleanItems(actualItems ?? []);
    const actual = items.length
      ? items.reduce((s, it) => s + (Number(it.qty) || 0) * (Number(it.unitPrice) || 0), 0)
      : Number(actualAmount);
    if (!isFinite(actual) || actual < 0) throw new BadRequestException('ยอดใช้จริงไม่ถูกต้อง');
    const itemsJson: any = items.length ? items : null;

    const estimate = this.shape(memo).grandTotal as number;
    if (actual > estimate) {
      // over budget → route the excess to the MD (or HRM) for re-approval
      const approverId =
        (await this.pickByRole('md', memo.companyId, user.id)) ?? (await this.pickByRole('md', undefined, user.id)) ??
        (await this.pickByRole('hrm', memo.companyId, user.id)) ?? (await this.pickByRole('hrm', undefined, user.id));
      if (!approverId) throw new BadRequestException('ไม่พบผู้อนุมัติสำหรับส่วนเกินงบ');
      const updated = await this.prisma.memo.update({
        where: { id },
        data: { actualAmount: actual, actualItems: itemsJson, settledAt: new Date(), overBudget: true, status: 'pending_hrmd', currentApproverId: approverId, closedAt: null },
        include: INCLUDE,
      });
      await this.audit(id, user.id, 'settle_over', `ยอดใช้จริง ${actual} เกินงบ ${estimate} → ขออนุมัติเพิ่ม ${actual - estimate}`);
      try { await this.mail.notifyPendingApprover(this.shape(updated)); } catch { /* noop */ }
      return this.shape(updated);
    }
    const updated = await this.prisma.memo.update({
      where: { id },
      data: { actualAmount: actual, actualItems: itemsJson, settledAt: new Date(), overBudget: false },
      include: INCLUDE,
    });
    await this.audit(id, user.id, 'settle', `ยอดใช้จริง ${actual} (คืนเงิน ${estimate - actual})`);
    return this.shape(updated);
  }

  async reject(user: JwtUser, id: number, comment?: string) {
    if (!comment || !comment.trim()) throw new BadRequestException('A reason is required to reject');
    const exId = await this.getExclusiveApproverId();
    const result = await this.prisma.$transaction(async (tx) => {
      const memo = await tx.memo.findUnique({ where: { id } });
      if (!memo) throw new NotFoundException('Memo not found');
      if (!this.canApprove(user, memo, exId)) throw new ForbiddenException('Cannot reject at current step');
      const step = memo.status === 'pending_manager' ? 'manager'
        : memo.status === 'pending_hrmd' ? user.role
        : memo.status === 'pending_fc' ? 'fc' : 'executive';
      await tx.approval.create({ data: { memoId: id, step, approvedBy: user.id, status: 'reject', comment: comment.trim() } });
      const updated = await tx.memo.update({
        where: { id }, data: { status: 'rejected', currentApproverId: null, closedAt: new Date(), onHold: false }, include: INCLUDE,
      });
      await tx.auditLog.create({ data: { memoId: id, userId: user.id, action: 'rejected', detail: `${step} rejected: ${comment.trim()}` } });
      return this.shape(updated);
    });
    try { await this.mail.notifyCreator(result, 'rejected', comment.trim()); } catch { /* noop */ }
    return result;
  }

  /**
   * Edit / add to the reason on an already-rejected memo. Allowed for the person
   * who rejected it, or MD / Owner / Admin. (The initial reason is required at
   * reject time; this lets them revise or expand it afterward.)
   */
  async updateRejectReason(user: JwtUser, id: number, comment?: string) {
    const text = (comment || '').trim();
    if (!text) throw new BadRequestException('กรุณาระบุเหตุผล');
    const memo = await this.prisma.memo.findUnique({ where: { id } });
    if (!memo) throw new NotFoundException('Memo not found');
    if (memo.status !== 'rejected') throw new BadRequestException('แก้ไขเหตุผลได้เฉพาะเอกสารที่ไม่อนุมัติเท่านั้น');
    const rej = await this.prisma.approval.findFirst({ where: { memoId: id, status: 'reject' }, orderBy: { approvedAt: 'desc' } });
    if (!rej) throw new NotFoundException('ไม่พบรายการไม่อนุมัติ');
    if (rej.approvedBy !== user.id && !['md', 'owner', 'admin'].includes(user.role))
      throw new ForbiddenException('เฉพาะผู้ที่กดไม่อนุมัติ หรือผู้บริหาร/แอดมิน เท่านั้นที่แก้ไขเหตุผลได้');
    await this.prisma.approval.update({ where: { id: rej.id }, data: { comment: text } });
    await this.audit(id, user.id, 'reject_reason_edited', text);
    const updated = await this.prisma.memo.findUnique({ where: { id }, include: INCLUDE });
    return this.shape(updated);
  }

  /**
   * "รอพิจารณา" — the current approver marks the memo as on-hold (under
   * consideration) without deciding yet. It stays assigned to the same
   * approver, who can later approve or reject it.
   */
  async hold(user: JwtUser, id: number, comment?: string) {
    const exId = await this.getExclusiveApproverId();
    const result = await this.prisma.$transaction(async (tx) => {
      const memo = await tx.memo.findUnique({ where: { id } });
      if (!memo) throw new NotFoundException('Memo not found');
      if (!this.canApprove(user, memo, exId)) throw new ForbiddenException('Cannot act at current step');
      const step = memo.status === 'pending_manager' ? 'manager'
        : memo.status === 'pending_hrmd' ? user.role
        : memo.status === 'pending_fc' ? 'fc' : 'executive';
      await tx.approval.create({ data: { memoId: id, step, approvedBy: user.id, status: 'hold', comment: comment?.trim() || null } });
      const updated = await tx.memo.update({ where: { id }, data: { onHold: true }, include: INCLUDE });
      await tx.auditLog.create({ data: { memoId: id, userId: user.id, action: 'held', detail: comment?.trim() || null } });
      return this.shape(updated);
    });
    try { await this.mail.notifyCreator(result, 'held', comment?.trim()); } catch { /* noop */ }
    return result;
  }

  // ---- Attachments (stored in Postgres as bytea) ----
  private async assertCanView(user: JwtUser, memo: any) {
    const allowedDepts = await this.allowedDeptIdsFor(user.id);
    const ok =
      memo.createdBy === user.id || memo.currentApproverId === user.id ||
      ['admin', 'executive', 'hrm', 'md', 'fc', 'owner'].includes(user.role) ||
      (!!allowedDepts && allowedDepts.includes(memo.departmentId) &&
        (memo.status !== 'draft' || memo.createdBy === user.id)) ||
      (['manager', 'staff'].includes(user.role) && memo.companyId === user.companyId && memo.departmentId === user.departmentId &&
        (memo.status !== 'draft' || memo.createdBy === user.id));
    if (ok) return;
    if ((memo as any).forwardedTo) {
      // a recipient of "ส่งปิดงาน" may view/download the memo's files
      const me = await this.prisma.user.findUnique({ where: { id: user.id }, select: { email: true } });
      if (me?.email && String((memo as any).forwardedTo).toLowerCase().includes(me.email.toLowerCase())) return;
    }
    const ap = await this.prisma.approval.findFirst({ where: { memoId: memo.id, approvedBy: user.id } });
    if (!ap) throw new ForbiddenException('Not allowed');
  }

  /**
   * Multer decodes the uploaded filename with latin1, so Thai (and other
   * multi-byte UTF-8) names arrive as mojibake ("à¸ˆà¸±à¸”…"). Re-interpret the
   * bytes as UTF-8. The round-trip guard makes it a no-op for names that are
   * already correct, so it's always safe to call.
   */
  private decodeFilename(name: string): string {
    if (!name) return name;
    try {
      const utf8 = Buffer.from(name, 'latin1').toString('utf8');
      if (utf8.includes('�')) return name; // invalid UTF-8 → leave as-is
      if (Buffer.from(utf8, 'utf8').toString('latin1') === name) return utf8;
    } catch { /* noop */ }
    return name;
  }

  async addAttachment(user: JwtUser, memoId: number, file: { originalname: string; mimetype: string; size: number; buffer: Buffer }, itemId?: number) {
    if (!file) throw new BadRequestException('No file uploaded');
    const memo = await this.prisma.memo.findUnique({ where: { id: memoId } });
    if (!memo) throw new NotFoundException('Memo not found');
    // If attaching to a specific line item, make sure it belongs to this memo.
    let linkItemId: number | null = null;
    if (itemId != null && !Number.isNaN(Number(itemId))) {
      const it = await this.prisma.memoItem.findFirst({ where: { id: Number(itemId), memoId }, select: { id: true } });
      if (!it) throw new BadRequestException('ไม่พบรายการที่ต้องการแนบไฟล์');
      linkItemId = it.id;
    }
    // Creator or admin may always attach. Additionally, on a REJECTED memo the
    // person who rejected it (or MD/Owner) may attach a file back with their note.
    let allowed = memo.createdBy === user.id || user.role === 'admin';
    if (!allowed && memo.status === 'rejected') {
      if (user.role === 'md' || user.role === 'owner') allowed = true;
      else {
        const rej = await this.prisma.approval.findFirst({ where: { memoId, status: 'reject', approvedBy: user.id } });
        if (rej) allowed = true;
      }
    }
    if (!allowed) throw new ForbiddenException('Only the creator can attach files');
    const filename = this.decodeFilename(file.originalname);
    const att = await this.prisma.attachment.create({
      data: {
        memoId,
        itemId: linkItemId,
        filename,
        mimeType: file.mimetype || 'application/octet-stream',
        size: file.size,
        data: file.buffer,
        uploadedBy: user.id,
      } as any,
      select: { id: true, itemId: true, filename: true, mimeType: true, size: true, createdAt: true } as any,
    });
    await this.audit(memoId, user.id, 'attachment_added', filename);
    return att;
  }

  async listAttachments(user: JwtUser, memoId: number) {
    const memo = await this.prisma.memo.findUnique({ where: { id: memoId } });
    if (!memo) throw new NotFoundException('Memo not found');
    await this.assertCanView(user, memo);
    return this.prisma.attachment.findMany({
      where: { memoId },
      select: { id: true, itemId: true, filename: true, mimeType: true, size: true, createdAt: true } as any,
      orderBy: { id: 'asc' },
    });
  }

  async getAttachment(user: JwtUser, memoId: number, attId: number) {
    const memo = await this.prisma.memo.findUnique({ where: { id: memoId } });
    if (!memo) throw new NotFoundException('Memo not found');
    await this.assertCanView(user, memo);
    const att = await this.prisma.attachment.findFirst({ where: { id: attId, memoId } });
    if (!att) throw new NotFoundException('Attachment not found');
    return att;
  }

  async deleteAttachment(user: JwtUser, memoId: number, attId: number) {
    const memo = await this.prisma.memo.findUnique({ where: { id: memoId } });
    if (!memo) throw new NotFoundException('Memo not found');
    if (memo.createdBy !== user.id && user.role !== 'admin') throw new ForbiddenException('Not allowed');
    await this.prisma.attachment.deleteMany({ where: { id: attId, memoId } });
    return { ok: true };
  }
}
