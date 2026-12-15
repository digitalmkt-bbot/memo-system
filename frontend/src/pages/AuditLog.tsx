import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, http } from '../api';
import { useI18n } from '../i18n';
import { useAuth } from '../auth';

// Filter categories (match the backend AuditService.CATEGORIES keys).
const CATS: [string, string, string][] = [
  ['', 'ทุกประเภท', 'All types'],
  ['create', 'สร้างเอกสาร', 'Create'],
  ['submit', 'ส่งอนุมัติ', 'Submit'],
  ['approve', 'อนุมัติ', 'Approve'],
  ['reject', 'ไม่อนุมัติ', 'Reject'],
  ['edit', 'แก้ไขเอกสาร', 'Edit'],
  ['status', 'เปลี่ยนสถานะ / ยกเลิก / พักเรื่อง', 'Status / cancel / hold'],
  ['close', 'ปิดงาน / ยอดใช้จริง', 'Close / settle'],
  ['review', 'ตรวจแล้ว (ปวีณา)', 'Review'],
  ['attach', 'แนบไฟล์', 'Attachment'],
  ['delete', 'ลบเอกสาร', 'Delete memo'],
  ['user', 'จัดการผู้ใช้', 'User management'],
  ['login', 'เข้าสู่ระบบ', 'Sign-in'],
];

const LABEL: Record<string, string> = {
  created: 'สร้างเอกสาร',
  submitted: 'ส่งอนุมัติ',
  approved_manager_final: 'อนุมัติ (หัวหน้าแผนก) — จบ',
  approved_manager_to_hr: 'อนุมัติ (หัวหน้าแผนก) → ส่ง HR',
  approved_manager_to_exec: 'อนุมัติ (หัวหน้าแผนก) → ส่ง Owner',
  approved_manager_final_no_hr: 'อนุมัติ (หัวหน้าแผนก) — จบ',
  approved_hr_to_exec: 'อนุมัติ (HR) → ส่ง Owner',
  approved_hrm_final: 'อนุมัติ (HR) — จบ',
  approved_rm_final: 'อนุมัติ (ผู้อนุมัติพิเศษ) — จบ',
  approved_md_final: 'อนุมัติ (MD) — จบ',
  approved_owner_final: 'อนุมัติ (Owner) — จบ',
  approved_final: 'อนุมัติ — จบ',
  owner_approved: 'Owner ลงนาม',
  rejected: 'ไม่อนุมัติ',
  reject_reason_edited: 'แก้เหตุผลไม่อนุมัติ',
  held: 'พักเรื่อง',
  edited: 'แก้ไขเอกสาร',
  edited_by_approver: 'ผู้อนุมัติแก้ไขรายละเอียด',
  cancelled: 'ยกเลิกเอกสาร',
  forwarded: 'ส่งปิดงาน',
  settle: 'บันทึกยอดใช้จริง',
  settle_over: 'ยอดใช้จริงเกินงบ',
  substitute_saved: 'ออกใบรับรองแทนใบเสร็จ',
  reviewed_by_marcom: 'ตรวจแล้ว (ปวีณา)',
  unreviewed_by_marcom: 'ยกเลิกการตรวจ',
  attachment_added: 'แนบไฟล์',
  memo_deleted: 'ลบเอกสาร',
  login: 'เข้าสู่ระบบ',
  login_failed: 'เข้าสู่ระบบไม่สำเร็จ',
  password_changed: 'เปลี่ยนรหัสผ่าน',
  user_created: 'เพิ่มผู้ใช้',
  user_updated: 'แก้ไขผู้ใช้',
  user_deleted: 'ลบผู้ใช้',
};

function actionLabel(a: string) {
  if (LABEL[a]) return LABEL[a];
  if (a.startsWith('status_override')) return 'เปลี่ยนสถานะ (ผู้บริหาร)';
  if (a.startsWith('approved')) return 'อนุมัติ';
  return a;
}

function actionColor(a: string) {
  if (a.startsWith('approved') || a === 'owner_approved') return 'bg-emerald-100 text-emerald-700';
  if (a === 'rejected' || a === 'memo_deleted' || a === 'user_deleted' || a === 'login_failed' || a === 'cancelled') return 'bg-rose-100 text-rose-700';
  if (a.startsWith('status_override') || a === 'held' || a === 'reject_reason_edited') return 'bg-amber-100 text-amber-700';
  if (a.startsWith('edited') || a.startsWith('user_') || a === 'password_changed') return 'bg-sky-100 text-sky-700';
  if (a === 'login') return 'bg-slate-100 text-slate-500';
  return 'bg-indigo-50 text-indigo-700';
}

function fmtTime(s: string, lang: string) {
  const d = new Date(s);
  return d.toLocaleString(lang === 'th' ? 'th-TH' : 'en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

const PAGE_SIZE = 50;

export function AuditLog() {
  const { lang, roleLabel } = useI18n();
  const { user } = useAuth();
  const th = lang === 'th';
  const [users, setUsers] = useState<any[]>([]);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [userId, setUserId] = useState('');
  const [category, setCategory] = useState('');
  const [q, setQ] = useState('');
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ total: number; rows: any[] }>({ total: 0, rows: [] });
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);

  const params = (p: number, size: number) => {
    const o: Record<string, string> = { page: String(p), pageSize: String(size) };
    if (from) o.from = from;
    if (to) o.to = to;
    if (userId) o.userId = userId;
    if (category) o.category = category;
    if (q.trim()) o.q = q.trim();
    return o;
  };

  const load = (p = page) => {
    setLoading(true);
    http.get('/audit', { params: params(p, PAGE_SIZE) })
      .then((r) => setData({ total: r.data.total, rows: r.data.rows }))
      .catch(() => setData({ total: 0, rows: [] }))
      .finally(() => setLoading(false));
  };

  useEffect(() => { if (user?.role === 'admin') api.users().then(setUsers).catch(() => {}); }, [user?.role]);
  useEffect(() => { if (user?.role === 'admin') load(page); }, [page, category, userId, from, to]);

  if (user?.role !== 'admin') {
    return <div className="card p-10 text-center text-gray-400">{th ? 'หน้านี้สำหรับผู้ดูแลระบบเท่านั้น' : 'Admins only.'}</div>;
  }

  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const search = (e: any) => { e.preventDefault(); if (page !== 1) setPage(1); else load(1); };
  const clear = () => { setFrom(''); setTo(''); setUserId(''); setCategory(''); setQ(''); setPage(1); };

  const exportCsv = async () => {
    setExporting(true);
    try {
      const r = await http.get('/audit', { params: params(1, 5000) });
      const esc = (v: any) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const head = ['เวลา', 'ผู้ใช้', 'อีเมล', 'บทบาท', 'การกระทำ', 'รหัสการกระทำ', 'เลขที่เอกสาร', 'เรื่อง', 'รายละเอียด'];
      const lines = r.data.rows.map((x: any) => [
        fmtTime(x.createdAt, 'th'), x.userName, x.userEmail, x.userRole ? roleLabel(x.userRole) : '', actionLabel(x.action), x.action,
        x.memoNo, x.memoSubject, x.detail,
      ].map(esc).join(','));
      const csv = '﻿' + [head.map(esc).join(','), ...lines].join('\r\n');
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url; a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e: any) { alert(e?.response?.data?.message || e.message); }
    finally { setExporting(false); }
  };

  return (
    <>
      <div className="flex items-center justify-between gap-3 mb-5 flex-wrap">
        <div>
          <h2 className="text-xl font-bold">Audit Log</h2>
          <p className="text-[12.5px] text-slate-400">{th ? 'บันทึกทุกการกระทำในระบบ — ใครทำอะไร เมื่อไหร่ (ผู้ดูแลระบบเท่านั้น)' : 'Every action in the system — who did what, when (admins only).'}</p>
        </div>
        <button className="btn btn-ghost" onClick={exportCsv} disabled={exporting || !data.total}>
          {exporting ? (th ? 'กำลังส่งออก…' : 'Exporting…') : (th ? 'ส่งออก CSV' : 'Export CSV')}
        </button>
      </div>

      <form onSubmit={search} className="flex items-center gap-2 mb-4 flex-wrap">
        <div className="flex items-center gap-1.5">
          <span className="text-[12px] text-slate-400">{th ? 'วันที่' : 'Date'}</span>
          <input type="date" className="input !w-auto !py-1.5 text-[13px]" value={from} max={to || undefined} onChange={(e) => { setFrom(e.target.value); setPage(1); }} />
          <span className="text-slate-400 text-[12px]">–</span>
          <input type="date" className="input !w-auto !py-1.5 text-[13px]" value={to} min={from || undefined} onChange={(e) => { setTo(e.target.value); setPage(1); }} />
        </div>
        <select className="input !w-auto !py-1.5 text-[13px]" value={userId} onChange={(e) => { setUserId(e.target.value); setPage(1); }}>
          <option value="">{th ? 'ผู้ใช้ทั้งหมด' : 'All users'}</option>
          {users.map((u) => <option key={u.id} value={u.id}>{u.name}{u.email ? ` (${u.email})` : ''}</option>)}
        </select>
        <select className="input !w-auto !py-1.5 text-[13px]" value={category} onChange={(e) => { setCategory(e.target.value); setPage(1); }}>
          {CATS.map(([k, t, en]) => <option key={k} value={k}>{th ? t : en}</option>)}
        </select>
        <input className="input !py-1.5 text-[13px] flex-1 min-w-[180px]" placeholder={th ? 'ค้นหา เลขที่เอกสาร / เรื่อง / รายละเอียด…' : 'Search memo no / subject / detail…'} value={q} onChange={(e) => setQ(e.target.value)} />
        <button className="btn btn-primary !py-1.5 text-[13px]">{th ? 'ค้นหา' : 'Search'}</button>
        {(from || to || userId || category || q) && <button type="button" className="btn btn-ghost !py-1.5 text-[13px]" onClick={clear}>{th ? 'ล้างตัวกรอง' : 'Clear'}</button>}
        <div className="flex-1" />
        <span className="text-[12px] text-slate-400">{th ? `พบ ${data.total.toLocaleString()} รายการ` : `${data.total.toLocaleString()} entries`}</span>
      </form>

      <div className="card overflow-x-auto">
        {loading ? <div className="p-10 text-center text-gray-400">{th ? 'กำลังโหลด…' : 'Loading…'}</div> :
          data.rows.length === 0 ? <div className="p-10 text-center text-gray-400">{th ? 'ไม่พบรายการ' : 'No entries'}</div> : (
            <table className="w-full min-w-[900px]">
              <thead>
                <tr className="bg-sand text-slate-500 text-[11px] uppercase tracking-wide">
                  <th className="text-left px-4 py-3 whitespace-nowrap">{th ? 'เวลา' : 'Time'}</th>
                  <th className="text-left px-4 py-3">{th ? 'ผู้ใช้' : 'User'}</th>
                  <th className="text-left px-4 py-3">{th ? 'การกระทำ' : 'Action'}</th>
                  <th className="text-left px-4 py-3">{th ? 'เอกสาร' : 'Memo'}</th>
                  <th className="text-left px-4 py-3">{th ? 'รายละเอียด' : 'Detail'}</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={r.id} className="border-t border-slate-200/70 align-top">
                    <td className="px-4 py-2.5 text-[12px] text-gray-500 whitespace-nowrap">{fmtTime(r.createdAt, lang)}</td>
                    <td className="px-4 py-2.5 text-[12.5px]">
                      <div className="font-semibold text-ink">{r.userName || '—'}</div>
                      {r.userRole && <div className="text-[11px] text-slate-400">{roleLabel(r.userRole)}</div>}
                    </td>
                    <td className="px-4 py-2.5">
                      <span className={'inline-block rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold whitespace-nowrap ' + actionColor(r.action)}>{actionLabel(r.action)}</span>
                    </td>
                    <td className="px-4 py-2.5 text-[12px] whitespace-nowrap">
                      {r.memoId ? (
                        <Link to={`/memos/view/${r.memoId}`} className="text-ocean-dark hover:underline" title={r.memoSubject || ''}>{r.memoNo || (th ? `ฉบับร่าง #${r.memoId}` : `Draft #${r.memoId}`)}</Link>
                      ) : <span className="text-slate-300">—</span>}
                    </td>
                    <td className="px-4 py-2.5 text-[12.5px] text-gray-600 break-words max-w-[420px]">{r.detail || ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>

      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 mt-4">
          <button className="btn btn-ghost !py-1.5 text-[13px]" disabled={page <= 1} onClick={() => setPage(page - 1)}>{th ? '‹ ก่อนหน้า' : '‹ Prev'}</button>
          <span className="text-[12.5px] text-slate-500">{th ? `หน้า ${page} / ${pages}` : `Page ${page} / ${pages}`}</span>
          <button className="btn btn-ghost !py-1.5 text-[13px]" disabled={page >= pages} onClick={() => setPage(page + 1)}>{th ? 'ถัดไป ›' : 'Next ›'}</button>
        </div>
      )}
    </>
  );
}
