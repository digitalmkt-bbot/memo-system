import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api } from '../api';
import { StatusTag } from '../ui';
import { useI18n } from '../i18n';
import { useAuth } from '../auth';

export function Memos() {
  const nav = useNavigate();
  const { t, lang } = useI18n();
  const { user } = useAuth();
  // Keep the active mailbox (sent / inbox / received / all) in the URL so pressing
  // "Back" from a memo returns to the SAME list (e.g. รออนุมัติ), not the default.
  const [sp, setSp] = useSearchParams();
  // The Owner is a pure approver (doesn't create memos), so hide the "ของฉัน"
  // (sent) mailbox for them and default their view to "รออนุมัติ" (inbox).
  const isOwner = user?.role === 'owner';
  const defaultBox = isOwner ? 'inbox' : 'sent';
  const box = sp.get('box') || defaultBox;
  const setBox = (k: string) => setSp(k === defaultBox ? {} : { box: k }, { replace: true });
  const [q, setQ] = useState('');
  const [rows, setRows] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  // Bulk approval: tick several pending memos in the inbox and approve them at once.
  const [sel, setSel] = useState<number[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [companies, setCompanies] = useState<any[]>([]);
  const [companyId, setCompanyId] = useState('');
  // Client-side filters: by status, and by created-date range.
  const [status, setStatus] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const canFilterCompany = ['admin', 'executive', 'hrm', 'md', 'fc'].includes(user?.role || '');

  const PENDING = ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'];
  const filtered = rows.filter((m) => {
    if (status) {
      if (status === 'pending') { if (!PENDING.includes(m.status)) return false; }
      else if (m.status !== status) return false;
    }
    if (dateFrom || dateTo) {
      const ts = new Date(m.createdAt).getTime();
      if (dateFrom) { const f = new Date(dateFrom); f.setHours(0, 0, 0, 0); if (ts < f.getTime()) return false; }
      if (dateTo) { const tt = new Date(dateTo); tt.setHours(23, 59, 59, 999); if (ts > tt.getTime()) return false; }
    }
    return true;
  });

  const ALL_BOXES: [string, string][] = [['sent', t('memos.boxSent')], ['inbox', t('memos.boxInbox')], ['received', t('memos.boxReceived')], ['all', t('memos.boxAll')]];
  const BOXES = isOwner ? ALL_BOXES.filter(([k]) => k !== 'sent') : ALL_BOXES;

  const load = () => {
    setLoading(true);
    setSel([]);
    const params: Record<string, string> = box === 'all' ? {} : { box };
    if (q) params.q = q;
    if (companyId) params.companyId = companyId;
    api.memos(params).then(setRows).catch(() => setRows([])).finally(() => setLoading(false));
  };

  // Multi-select is only offered in the inbox (memos awaiting this user's approval).
  const showSelect = box === 'inbox';
  const toggleSel = (e: any, mid: number) => { e.stopPropagation(); setSel((xs) => xs.includes(mid) ? xs.filter((x) => x !== mid) : [...xs, mid]); };
  const toggleAll = () => { const ids = filtered.map((m) => m.id); setSel((xs) => xs.length === ids.length ? [] : ids); };
  const bulkApprove = async () => {
    if (!sel.length) return;
    if (!window.confirm(lang === 'th' ? `อนุมัติ ${sel.length} รายการที่เลือก?` : `Approve ${sel.length} selected?`)) return;
    setBulkBusy(true);
    try {
      const r = await api.bulkApprove(sel);
      const ok = r?.approved?.length ?? 0; const skip = r?.skipped?.length ?? 0;
      alert(lang === 'th' ? `อนุมัติแล้ว ${ok} รายการ${skip ? ` (ข้าม ${skip} รายการที่อนุมัติไม่ได้)` : ''}` : `Approved ${ok}${skip ? `, skipped ${skip}` : ''}`);
      load();
    } catch (e: any) { alert(e?.response?.data?.message || e.message); } finally { setBulkBusy(false); }
  };
  useEffect(() => { if (canFilterCompany) api.companies().then(setCompanies).catch(() => {}); }, [canFilterCompany]);
  useEffect(() => { load(); }, [box, companyId]);

  const del = async (e: any, m: any) => {
    e.stopPropagation();
    if (!window.confirm(`ลบ ${m.memoNo || 'บันทึกนี้'} ?`)) return;
    try { await api.deleteMemo(m.id); load(); } catch (err: any) { alert(err?.response?.data?.message || err.message); }
  };

  return (
    <>
      <div className="flex items-center justify-between gap-3 mb-5 flex-wrap">
        <h2 className="text-xl font-bold">{t('memos.title')}</h2>
        <button className="btn btn-primary" onClick={() => nav('/memos/create')}>{t('memos.newMemo')}</button>
      </div>

      <div className="flex items-center gap-2 mb-4 flex-wrap">
        {BOXES.map(([k, l]) => (
          <button key={k} onClick={() => setBox(k)}
            className={'px-4 py-2 rounded-xl text-[13px] font-semibold transition-all ' +
              (box === k ? 'text-white bg-gradient-to-br from-[#34d399] to-[#10b981] shadow-neu-sm' : 'bg-surface text-slate-500 shadow-neu-sm hover:text-ocean-dark')}>
            {l}
          </button>
        ))}
        <div className="flex-1 min-w-0" />
        {canFilterCompany && (
          <select className="input !w-auto !py-1.5" value={companyId} onChange={(e) => setCompanyId(e.target.value)}>
            <option value="">{t('dashboard.allCompanies')}</option>
            {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        <form onSubmit={(e) => { e.preventDefault(); load(); }} className="flex gap-2 flex-1 sm:flex-none min-w-[180px]">
          <input className="input !py-1.5 flex-1 sm:w-56" placeholder={t('memos.searchPlaceholder')} value={q} onChange={(e) => setQ(e.target.value)} />
          <button className="btn btn-ghost !py-1.5 shrink-0">{t('common.search')}</button>
        </form>
      </div>

      {/* Filters: by status and by created-date range */}
      <div className="flex items-center gap-2 mb-4 flex-wrap">
        <select className="input !w-auto !py-1.5 text-[13px]" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">{lang === 'th' ? 'ทุกสถานะ' : 'All statuses'}</option>
          <option value="pending">{lang === 'th' ? 'รออนุมัติ' : 'Pending'}</option>
          <option value="approved">{lang === 'th' ? 'อนุมัติแล้ว' : 'Approved'}</option>
          <option value="rejected">{lang === 'th' ? 'ไม่อนุมัติ' : 'Rejected'}</option>
          <option value="cancelled">{lang === 'th' ? 'ยกเลิก' : 'Cancelled'}</option>
          <option value="draft">{lang === 'th' ? 'ฉบับร่าง' : 'Draft'}</option>
        </select>
        <div className="flex items-center gap-1.5">
          <span className="text-[12px] text-slate-400">{lang === 'th' ? 'วันที่' : 'Date'}</span>
          <input type="date" className="input !w-auto !py-1.5 text-[13px]" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} />
          <span className="text-slate-400 text-[12px]">–</span>
          <input type="date" className="input !w-auto !py-1.5 text-[13px]" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} />
        </div>
        {(status || dateFrom || dateTo) && (
          <button className="btn btn-ghost !py-1.5 text-[13px]" onClick={() => { setStatus(''); setDateFrom(''); setDateTo(''); }}>{lang === 'th' ? 'ล้างตัวกรอง' : 'Clear'}</button>
        )}
        <div className="flex-1 min-w-0" />
        <span className="text-[12px] text-slate-400">{lang === 'th' ? `พบ ${filtered.length} รายการ` : `${filtered.length} memos`}</span>
      </div>

      {showSelect && (
        <div className="flex items-center gap-3 mb-3">
          <button className="btn btn-primary !py-1.5 text-[13px] disabled:opacity-50" disabled={!sel.length || bulkBusy} onClick={bulkApprove}>
            {bulkBusy ? (lang === 'th' ? 'กำลังอนุมัติ…' : 'Approving…') : (lang === 'th' ? `อนุมัติที่เลือก (${sel.length})` : `Approve selected (${sel.length})`)}
          </button>
          {sel.length > 0 && <button className="btn btn-ghost !py-1.5 text-[13px]" onClick={() => setSel([])}>{lang === 'th' ? 'ล้างที่เลือก' : 'Clear'}</button>}
          <span className="text-[12px] text-slate-400">{lang === 'th' ? 'เลือกหลายรายการเพื่ออนุมัติพร้อมกัน' : 'Select multiple to approve at once'}</span>
        </div>
      )}

      <div className="card overflow-x-auto">
        {loading ? <div className="p-10 text-center text-gray-400">{t('common.loading')}</div> :
          filtered.length === 0 ? <div className="p-10 text-center text-gray-400">{t('memos.noMemos')}</div> : (
            <table className="w-full min-w-[780px]">
              <thead>
                <tr className="bg-sand text-slate-500 text-[11px] uppercase tracking-wide">
                  {showSelect && <th className="px-3 py-3 w-9"><input type="checkbox" aria-label="select all" checked={filtered.length > 0 && sel.length === filtered.length} onChange={toggleAll} className="w-4 h-4 accent-emerald-600" /></th>}
                  <th className="text-left px-4 py-3">{t('memos.colNo')}</th>
                  <th className="text-left px-4 py-3">{t('memos.colSubject')}</th>
                  <th className="text-left px-4 py-3">{t('memos.colCompanyDept')}</th>
                  <th className="text-left px-4 py-3">{t('memos.colFrom')}</th>
                  <th className="text-right px-4 py-3">{lang === 'th' ? 'จำนวนเงิน' : 'Amount'}</th>
                  <th className="text-right px-4 py-3">{t('memos.colStatus')}</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((m) => (
                  <tr key={m.id} onClick={() => nav(`/memos/view/${m.id}`, { state: { queue: filtered.map((r) => r.id), box } })}
                    className="border-t border-slate-200/70 hover:bg-ocean-light cursor-pointer">
                    {showSelect && <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}><input type="checkbox" aria-label="select" checked={sel.includes(m.id)} onChange={(e) => toggleSel(e, m.id)} className="w-4 h-4 accent-emerald-600" /></td>}
                    <td className="px-4 py-3 text-[12px] text-gray-500 whitespace-nowrap">{m.memoNo || '—'}</td>
                    <td className="px-4 py-3 text-[13.5px]">{m.subject}</td>
                    <td className="px-4 py-3 text-[12.5px] text-gray-500">{m.companyCode}/{m.deptCode}</td>
                    <td className="px-4 py-3 text-[12.5px]">{m.fromName}</td>
                    <td className="px-4 py-3 text-right text-[12.5px] font-semibold text-ocean-dark whitespace-nowrap">฿{(Number(m.grandTotal ?? m.totalAmount) || 0).toLocaleString(undefined, { maximumFractionDigits: 0 })}</td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex items-center justify-end gap-2">
                        <StatusTag s={m.status} />
                        {(user?.role === 'admin' || m.createdBy === user?.id) && (
                          <button onClick={(e) => del(e, m)} title={lang === 'th' ? 'ลบ' : 'Delete'} className="text-rose-400 hover:text-rose-600 shrink-0">
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" /></svg>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
      </div>
    </>
  );
}
