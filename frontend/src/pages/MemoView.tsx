import { Fragment, useEffect, useRef, useState } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import { api, BASE, getToken } from '../api';
import { StatusTag, fmtDate, fmtDay } from '../ui';
import { useAuth } from '../auth';
import { useI18n } from '../i18n';

function money(n: number) { return (Number(n) || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
const CAT_KEY: Record<string, string> = { general: 'catGeneral', budget: 'catBudget', advance: 'catAdvance', procurement: 'catProcurement', salary: 'catSalary', allowance: 'catAllowance', fuel: 'catFuel', island: 'catIsland', info: 'catInfo', other: 'catOther' };
// Accounting mailbox depends on the company: ANDAMAN SUNDAY uses its own domain.
const acEmailFor = (companyCode?: string) => companyCode === 'ANDAMAN' ? 'ac@andamansunday.com' : 'ac@loveandaman.com';
const fwdOpts = (companyCode?: string) => [
  { email: acEmailFor(companyCode), label: `ฝ่ายบัญชี · ${acEmailFor(companyCode)}` },
  { email: 'hr@loveandaman.com', label: 'ฝ่ายบุคคล · hr@loveandaman.com' },
  { email: 'apm@loveandaman.com', label: 'ฝ่ายจัดซื้อ · apm@loveandaman.com' },
];
function fmtSize(n: number) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

export function MemoView() {
  const { id } = useParams();
  const nav = useNavigate();
  const location = useLocation();
  const { user } = useAuth();
  const { t, lang, roleLabel } = useI18n();
  const mid = Number(id);
  const [data, setData] = useState<any>(null);
  const [atts, setAtts] = useState<any[]>([]);
  const [uploading, setUploading] = useState(false);
  const [itemUploading, setItemUploading] = useState<number | null>(null);
  const [modal, setModal] = useState<'approve' | 'reject' | 'hold' | null>(null);
  const [comment, setComment] = useState('');
  const [preview, setPreview] = useState<{ url: string; mime: string; name: string; heic?: boolean; loading?: boolean } | null>(null);
  const [fwd, setFwd] = useState(false);
  const [recips, setRecips] = useState<string[]>([]);
  const [fwdBusy, setFwdBusy] = useState(false);
  const [pick, setPick] = useState(false);
  const [approverList, setApproverList] = useState<any[]>([]);
  const [chosen, setChosen] = useState('');
  const [submitBusy, setSubmitBusy] = useState(false);
  const [cancelBusy, setCancelBusy] = useState(false);
  const [ownerBusy, setOwnerBusy] = useState(false);
  const [ovBusy, setOvBusy] = useState(false);
  const [exclSel, setExclSel] = useState<number[]>([]);
  const toggleExcl = (itemId: number) => setExclSel((xs) => xs.includes(itemId) ? xs.filter((x) => x !== itemId) : [...xs, itemId]);
  const [pdfView, setPdfView] = useState<string | null>(null);
  const [pdfBusy, setPdfBusy] = useState(false);
  const [actRows, setActRows] = useState<any[]>([]);
  const [settleBusy, setSettleBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const actTotal = actRows.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(String(r.unitPrice).replace(/,/g, '')) || 0), 0);

  const settle = async () => {
    const items = actRows
      .filter((r) => String(r.name || '').trim())
      .map((r) => ({ name: String(r.name).trim(), detail: r.detail || '', qty: Number(r.qty) || 0, unit: r.unit || '', unitPrice: Number(String(r.unitPrice).replace(/,/g, '')) || 0 }));
    if (!items.length) { alert(lang === 'th' ? 'กรุณาใส่รายการใช้จริงอย่างน้อย 1 รายการ' : 'Add at least one item'); return; }
    setSettleBusy(true);
    try {
      const r = await api.settleMemo(mid, { actualItems: items });
      setActRows([]);
      await load();
      const act = Number(r?.actualAmount ?? actTotal);
      alert(lang === 'th'
        ? `บันทึกยอดใช้จริงแล้ว: ฿${act.toLocaleString()} — กด "ส่งปิดงานเพิ่ม / ส่งอัปเดต" เพื่อส่งยอดล่าสุด`
        : `Saved actual usage: ฿${act.toLocaleString()}`);
    }
    catch (e: any) { alert(e?.response?.data?.message || e.message); } finally { setSettleBusy(false); }
  };

  const openPdfPreview = async () => {
    setPdfBusy(true);
    try { setPdfView(await api.pdfBlobUrl(mid)); } catch (e: any) { alert(e?.response?.data?.message || e.message); } finally { setPdfBusy(false); }
  };
  const closePdfPreview = () => { if (pdfView) URL.revokeObjectURL(pdfView); setPdfView(null); };

  const canPreview = (mime: string) => !!mime && (mime.startsWith('image/') || mime === 'application/pdf');
  const openPreview = async (a: any) => {
    // Browsers can't render .heic/.heif (iPhone photos) — the server converts those
    // to JPEG so they display inline.
    const isHeic = /heic|heif/i.test(a.mimeType || '') || /\.(heic|heif)$/i.test(a.filename || '');
    try {
      if (isHeic) {
        setPreview({ url: '', mime: 'image/jpeg', name: a.filename, loading: true });
        try {
          const jpegUrl = await api.attachmentPreviewBlobUrl(mid, a.id);
          setPreview({ url: jpegUrl, mime: 'image/jpeg', name: String(a.filename || 'image').replace(/\.(heic|heif)$/i, '.jpg') });
        } catch {
          const url = await api.attachmentBlobUrl(mid, a.id);
          setPreview({ url, mime: a.mimeType || 'image/heic', name: a.filename, heic: true });
        }
        return;
      }
      const url = await api.attachmentBlobUrl(mid, a.id);
      setPreview({ url, mime: a.mimeType, name: a.filename });
    } catch (e: any) { alert(e.message); }
  };
  const closePreview = () => {
    if (preview) URL.revokeObjectURL(preview.url);
    setPreview(null);
  };

  const load = () => api.memo(mid).then(setData).catch(() => nav('/memos'));
  const loadAtts = () => api.listAttachments(mid).then(setAtts).catch(() => setAtts([]));
  useEffect(() => { load(); loadAtts(); }, [mid]);
  // Arriving from "create → send" when the creator has no default approver:
  // open the picker automatically so they can choose who to send to.
  useEffect(() => {
    if (!data || !(location.state as any)?.pickApprover) return;
    if (data.memo.createdBy !== user?.id || data.memo.status !== 'draft') return;
    api.approvers().then((list) => { setApproverList(list); setChosen(list[0]?.id ? String(list[0].id) : ''); setPick(true); }).catch(() => {});
    window.history.replaceState({}, '');
  }, [data]);
  // Pre-fill the actual-usage editor with the previously saved items so the
  // recorded amount can be reviewed and EDITED (not re-typed from scratch).
  useEffect(() => {
    const its = (data?.memo?.actualItems as any[]) || [];
    if (its.length) setActRows(its.map((it: any) => ({ name: it.name || '', qty: it.qty ?? 1, unitPrice: it.unitPrice ?? '' })));
  }, [data]);
  if (!data) return <div className="card p-6">{t('common.loading')}</div>;

  const { memo, approvals, canApprove, canReview } = data;
  const confirmReview = async () => {
    // Confirm once; once confirmed the review CANNOT be removed.
    if (memo.reviewedByMarcom) return;
    if (!window.confirm(lang === 'th'
      ? 'ยืนยันว่า "ตรวจแล้ว" โดย นางสาวปวีณา ฤทธยานนท์?\n\nเมื่อยืนยันแล้วจะเอาออกไม่ได้'
      : 'Confirm "reviewed" by Paweena Ritthayanon?\n\nThis cannot be undone.')) return;
    try { await api.reviewMemo(mid, true); await load(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
  };
  // Browsing queue passed from the list: lets the approver jump to the next/prev
  // memo without going back, and lets "Back" return to the SAME mailbox.
  const navState = (location.state as any) || {};
  const queue: number[] = Array.isArray(navState.queue) ? navState.queue : [];
  const fromBox: string = navState.box || '';
  const backTo = fromBox ? `/memos?box=${fromBox}` : null;
  const qIdx = queue.indexOf(mid);
  const nextId = qIdx >= 0 && qIdx < queue.length - 1 ? queue[qIdx + 1] : null;
  const prevId = qIdx > 0 ? queue[qIdx - 1] : null;
  const goMemo = (tid: number) => nav(`/memos/view/${tid}`, { state: { queue, box: fromBox } });
  // Signature boxes are ROLE-based: each approver appears in the box for THEIR
  // OWN role. So the MD always shows in "กรรมการผู้จัดการ" — never in "ผจก.แผนก".
  const mgrAppr = approvals.find((a: any) => a.approverRole === 'manager' && a.status === 'approve');
  const hrmAppr = approvals.find((a: any) => a.approverRole === 'hrm' && a.status === 'approve');
  const mdAppr = approvals.find((a: any) => a.approverRole === 'md' && a.status === 'approve');
  const ownerAppr = approvals.find((a: any) => a.approverRole === 'owner' && a.status === 'approve');
  // Person currently expected to sign — shown greyed in the box for their role.
  const isPending = ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'].includes(memo.status);
  const isExecStep = memo.status === 'pending_executive'; // MD & Owner equal — both pending
  const pendMgr = isPending && memo.currentApproverRole === 'manager' ? memo.currentApproverName : null;
  const pendHrm = isPending && memo.currentApproverRole === 'hrm' ? memo.currentApproverName : null;
  const pendMd = (isExecStep || (isPending && memo.currentApproverRole === 'md')) ? (memo.currentApproverName || 'กรรมการผู้จัดการ') : null;
  // When the creator IS a department manager AND the memo genuinely skips the
  // manager step (no separate manager is approving), the creator fills the
  // "ผจก.แผนก" box themselves. But if the memo is routed to a real manager
  // (their configured first approver is a manager — pendMgr set), show THAT
  // approver instead of the creator.
  const mgrFallback = !mgrAppr && !pendMgr && memo.creatorRole === 'manager' ? memo.creatorName : null;
  const items = memo.items || [];
  const lineNetOf = (it: any) => Math.max(0, (Number(it.qty) || 0) * (Number(it.unitPrice) || 0) - (Number(it.discount) || 0));
  const subtotal = memo.subTotal ?? items.reduce((s: number, it: any) => s + lineNetOf(it), 0);
  const memoDiscount = Number(memo.discount) || 0;
  const totalLineDiscount = items.reduce((s: number, it: any) => s + (Number(it.discount) || 0), 0);
  const netTotal = memo.totalAmount ?? Math.max(0, subtotal - memoDiscount);
  const vatAmount = memo.vatAmount ?? (memo.vat ? netTotal * 0.07 : 0);
  const grandTotal = memo.grandTotal ?? (netTotal + vatAmount);
  const isCreator = memo.createdBy === user?.id;
  // Per-item approval: MD/Owner, at the final (executive) step, on a memo with >1 line.
  // MD/Owner are top authority and finalize at ANY step, so per-item selection is
  // available whenever they can approve a multi-line memo — including HR-route
  // categories (ค่าลงเกาะ ฯลฯ) that never reach the executive step.
  const canItemSelect = (user?.role === 'md' || user?.role === 'owner') && canApprove && isPending && items.length > 1;
  const isStruck = (it: any) => !!it.excluded || exclSel.includes(it.id);

  // "ใบรับรองแทนใบเสร็จรับเงิน" — Love Island letterhead, blank fillable table,
  // reference number auto-pulled from this memo. User types the rows themselves.
  const openSubstitute = () => {
    const esc = (s: any) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
    // Letterhead switches to Andaman Sunday when the memo is issued in its name.
    const isAS = memo.companyCode === 'ANDAMAN';
    const logo = window.location.origin + (isAS ? '/andaman-logo.png' : '/love-logo.png');
    const B = isAS
      ? { name: 'Andaman Sunday Co., Ltd.', pri: '#492B13', accent: 'linear-gradient(90deg,#C24105 55%,#E6B233 55%)', addr: '9/240 Sakdidej Rd.,<br>T.Talad Nuea, A.Muang, Phuket 83000<br>Email : info@andamansunday.com' }
      : { name: 'Love Island Co., Ltd.', pri: '#17263f', accent: 'linear-gradient(90deg,#17263f 55%,#23b4d8 55%)', addr: '9/239-240 Sakdidej Road<br>T.Talat Nuea A.Mueang Phuket 83000<br>T: +66 76 390 250<br>E-mail : info@loveandaman.com' };
    const canSave = isCreator || user?.role === 'admin'; // attach into the memo (any status); it also re-closes if already forwarded
    const html = `<!doctype html><html lang="th"><head><meta charset="utf-8"><title>ใบรับรองแทนใบเสร็จรับเงิน ${esc(memo.memoNo || '')}</title>
    <style>
      @page{size:A4;margin:14mm}
      *{box-sizing:border-box} body{font-family:'Sarabun','TH Sarabun New',Tahoma,sans-serif;color:#111;padding:24px;width:210mm;max-width:100%;margin:auto}
      .head{display:flex;justify-content:space-between;align-items:flex-start;gap:16px}
      .co{font-size:22px;font-weight:800;color:${B.pri};margin:0}
      .bar{height:6px;width:96px;background:${B.accent};margin:6px 0 10px}
      .addr{font-size:11.5px;color:#555;line-height:1.7}
      .head-right{text-align:right}
      .logo{width:150px;height:auto}
      .ref{font-size:14px;font-weight:700;color:${B.pri};margin-top:18px}
      .rule{border-top:2px solid ${B.pri};margin:10px 0}
      h1{text-align:center;font-size:21px;margin:8px 0;font-weight:800;color:${B.pri}}
      .top{display:flex;align-items:flex-end;gap:8px;margin:16px 0 10px;font-size:15px}
      .fill{border-bottom:1px dotted #333;min-height:20px;padding:0 6px;font-weight:600;display:inline-block}
      .top .fill{flex:1}
      table{width:100%;border-collapse:collapse;font-size:14px}
      th,td{border:1px solid #333;padding:6px 8px;vertical-align:top}
      th{background:${B.pri};color:#fff;text-align:center;font-weight:600}
      td.c{text-align:center} td.r{text-align:right} td.amt:empty:before{content:'';}
      td[contenteditable]{min-height:26px;outline:none}
      .sum{display:flex}
      .sum .words{flex:1;border:1px solid #333;border-top:none;text-align:center;padding:8px;font-weight:600;background:#f3f4f6}
      .sum .lbl{border:1px solid #333;border-top:none;padding:8px 12px;font-weight:600}
      .sum .val{border:1px solid #333;border-top:none;border-left:none;padding:8px 16px;text-align:right;font-weight:700;min-width:140px;background:#f3f4f6}
      .body{font-size:15px;line-height:2.1;margin-top:22px}
      .sign{margin-top:44px;text-align:center;font-size:15px}
      .sign .fill{min-width:280px}
      .signline{font-style:italic;color:#22206a;font-size:16px;border-bottom:1px dotted #333;padding:0 18px;min-width:260px;display:inline-block;text-align:center}
      .noprint{text-align:center;margin-bottom:18px;display:flex;gap:8px;justify-content:center}
      .noprint button{font-family:inherit;font-size:14px;padding:8px 18px;border-radius:8px;border:1px solid #10b981;background:#10b981;color:#fff;cursor:pointer}
      .noprint button.alt{background:#fff;color:#0f766e;border-color:#0f766e}
      .addbtn{font-family:inherit;font-size:14px;padding:9px 20px;border-radius:10px;border:1px solid #cbd5e1;background:#fff;color:#334155;cursor:pointer;font-weight:600}
      .addbtn:hover{background:#f8fafc}
      td.empty{text-align:center;color:#94a3b8;padding:18px}
      td .del{border:none;background:transparent;color:#dc2626;cursor:pointer;font-size:14px}
      @media print{body{padding:0}.noprint{display:none}.act{display:none}}
    </style></head><body>
      <div class="noprint"><button type="button" id="add" class="alt">+ เพิ่มแถว</button><button type="button" onclick="window.print()">พิมพ์ / บันทึกเป็น PDF</button>${canSave ? '<button type="button" id="saveBtn" title="แนบไฟล์ใบแทนเข้าเอกสารในระบบ (และส่งปิดงานซ้ำถ้าเคยปิดงานแล้ว)">💾 บันทึกเข้าระบบ (แนบใน Memo)</button>' : ''}</div>
      <div class="head">
        <div>
          <div class="co">${B.name}</div>
          <div class="bar"></div>
          <div class="addr">${B.addr}</div>
        </div>
        <div class="head-right">
          <img class="logo" src="${logo}" alt="${esc(B.name)}" onerror="this.style.display='none'"/>
          <div class="ref">เลขที่อ้างอิง : ${esc(memo.memoNo || '(ฉบับร่าง — ออกเลขเมื่อส่งอนุมัติ)')}</div>
        </div>
      </div>
      <div class="rule"></div>
      <h1>ใบรับรองแทนใบเสร็จรับเงิน</h1>
      <div class="rule"></div>
      <div class="top"><span>บจ. / หจก.</span><span class="fill" id="f_buyer" contenteditable="true"></span><span>(ผู้ซื้อ/ผู้รับบริการ)</span></div>
      <table>
        <thead><tr><th style="width:120px">วัน เดือน ปี</th><th>รายละเอียดรายจ่าย</th><th style="width:130px">จำนวนเงิน</th><th style="width:120px">หมายเหตุ</th><th class="act" style="width:34px"></th></tr></thead>
        <tbody id="rows"></tbody>
      </table>
      <div class="sum"><div class="words">( <span id="words">ศูนย์บาทถ้วน</span> )</div><div class="lbl">รวมทั้งสิ้น</div><div class="val"><span id="total">0.00</span></div></div>
      <div class="body">
        ข้าพเจ้า <span class="fill" id="f_payer" contenteditable="true">${esc(memo.creatorName || memo.fromName || '')}</span> (ผู้เบิกจ่าย) &nbsp; ตำแหน่ง <span class="fill" id="f_role" contenteditable="true">${esc(memo.creatorRole ? roleLabel(memo.creatorRole) : '')}</span><br>
        ขอรับรองว่า รายจ่ายข้างต้นนี้ไม่อาจเรียกเก็บใบเสร็จรับเงินจากผู้รับได้ และข้าพเจ้าได้จ่ายไปในงานของทาง บจก.เลิฟไอแลนด์ โดยแท้ &nbsp;
        ตั้งแต่วันที่ <span class="fill" id="f_from" contenteditable="true"></span> ถึงวันที่ <span class="fill" id="f_to" contenteditable="true"></span>
      </div>
      <div class="sign">ลงชื่อ <span class="signline" contenteditable="true">${esc(memo.creatorName || memo.fromName || '')}</span> (ผู้เบิกจ่าย)<br>( <span class="fill" id="f_sign" style="min-width:240px" contenteditable="true">${esc(memo.creatorName || memo.fromName || '')}</span> )</div>
      <script>
        var digits=['ศูนย์','หนึ่ง','สอง','สาม','สี่','ห้า','หก','เจ็ด','แปด','เก้า'];
        var places=['','สิบ','ร้อย','พัน','หมื่น','แสน','ล้าน'];
        function readGroup(s){var r='';var len=s.length;for(var i=0;i<len;i++){var d=parseInt(s[i],10);var pl=len-i-1;if(!d)continue;if(pl===0&&d===1&&len>1)r+='เอ็ด';else if(pl===1&&d===1)r+='สิบ';else if(pl===1&&d===2)r+='ยี่สิบ';else r+=digits[d]+places[pl];}return r;}
        function readNumber(n){if(n===0)return 'ศูนย์';var parts=[];var str=String(n);while(str.length>6){parts.unshift(str.slice(-6));str=str.slice(0,-6);}parts.unshift(str);var out='';for(var i=0;i<parts.length;i++){out+=readGroup(parts[i]);if(i<parts.length-1)out+='ล้าน';}return out||'ศูนย์';}
        function bahtText(a){var num=Math.abs(Math.round((Number(a)||0)*100)/100);var b=Math.floor(num);var st=Math.round((num-b)*100);var t=readNumber(b)+'บาท';t+=st>0?readNumber(st)+'สตางค์':'ถ้วน';return t;}
        function recompute(){var cells=document.querySelectorAll('td.amt');var sum=0;cells.forEach(function(c){var v=parseFloat((c.innerText||'').replace(/[, ]/g,''))||0;sum+=v;});document.getElementById('total').innerText=sum.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});document.getElementById('words').innerText=bahtText(sum);}
        function addRow(){var tr=document.createElement('tr');var mk=function(cls){var td=document.createElement('td');td.contentEditable='true';if(cls)td.className=cls;return td;};tr.appendChild(mk('c'));tr.appendChild(mk(''));tr.appendChild(mk('amt r'));tr.appendChild(mk(''));var act=document.createElement('td');act.className='act';var del=document.createElement('button');del.type='button';del.className='del';del.textContent='✕';del.onclick=function(){tr.remove();recompute();};act.appendChild(del);tr.appendChild(act);document.getElementById('rows').appendChild(tr);}
        document.getElementById('rows').addEventListener('input',recompute);
        document.getElementById('add').onclick=addRow;
        for(var i=0;i<6;i++)addRow();
        var API=${JSON.stringify(BASE)}, MID=${mid}, TOKEN=${JSON.stringify(getToken() || '')};
        function txt(id){var e=document.getElementById(id);return e?(e.innerText||'').trim():'';}
        function collect(){var items=[];document.querySelectorAll('#rows tr').forEach(function(tr){var td=tr.querySelectorAll('td');if(td.length<4)return;var date=(td[0].innerText||'').trim(),detail=(td[1].innerText||'').trim(),amount=parseFloat((td[2].innerText||'').replace(/[, ]/g,''))||0,note=(td[3].innerText||'').trim();if(date||detail||amount||note)items.push({date:date,detail:detail,amount:amount,note:note});});return {buyer:txt('f_buyer'),payerName:txt('f_payer'),payerRole:txt('f_role'),dateFrom:txt('f_from'),dateTo:txt('f_to'),signName:txt('f_sign'),items:items};}
        var sb=document.getElementById('saveBtn');
        if(sb){sb.onclick=function(){sb.disabled=true;var old=sb.textContent;sb.textContent='กำลังบันทึก…';fetch(API+'/memos/'+MID+'/substitute',{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+TOKEN},body:JSON.stringify(collect())}).then(function(r){return r.ok?r.json():r.text().then(function(t){throw new Error(t||('HTTP '+r.status));});}).then(function(res){alert(res.forwarded?'บันทึกใบแทนเข้าเอกสาร และส่งปิดงานซ้ำ (reply เมลเดิม) แล้ว':'บันทึกใบแทนเข้าเอกสารแล้ว');try{if(window.opener&&!window.opener.closed)window.opener.location.reload();}catch(e){}}).catch(function(e){alert('บันทึกไม่สำเร็จ: '+e.message);}).finally(function(){sb.disabled=false;sb.textContent=old;});};}
      <\/script>
    </body></html>`;
    const w = window.open('', '_blank');
    if (!w) { alert(lang === 'th' ? 'กรุณาอนุญาตให้เปิดหน้าต่างใหม่ (ป๊อปอัป)' : 'Please allow pop-ups'); return; }
    w.document.write(html);
    w.document.close();
  };

  const isOpen = !['approved', 'rejected', 'cancelled'].includes(memo.status);
  // On a REJECTED memo, the person who rejected (or MD/Owner/Admin) can edit the
  // reason and attach a file back.
  const rejAppr = [...approvals].reverse().find((a: any) => a.status === 'reject');
  const canEditReject = memo.status === 'rejected' && !!rejAppr &&
    (rejAppr.approvedBy === user?.id || ['md', 'owner', 'admin'].includes(user?.role || ''));
  // creator may attach files while in progress AND after final approval/close
  // (e.g. tax invoice / receipt / bill for the approved memo); on a rejected memo
  // the rejecter / MD / Owner / Admin may attach a supporting file back.
  const canAttach = (isCreator && (isOpen || memo.status === 'approved')) || canEditReject;

  const act = async () => {
    try {
      if (modal === 'approve') await api.approveMemo(mid, comment, undefined, canItemSelect ? exclSel : undefined);
      else if (modal === 'reject') { if (!comment.trim()) return alert(t('view.reasonRequired')); await api.rejectMemo(mid, comment); }
      else if (modal === 'hold') await api.holdMemo(mid, comment);
      setModal(null); setComment(''); setExclSel([]); load();
    } catch (e: any) { alert(e.message); }
  };
  const doOwnerApprove = async () => {
    if (!window.confirm(lang === 'th'
      ? 'ลงนามอนุมัติในฐานะผู้บริหาร/Owner ?\nลายเซ็นของท่านจะปรากฏบนเอกสารและ PDF'
      : 'Sign as Owner? Your signature will appear on the memo and PDF.')) return;
    setOwnerBusy(true);
    try { await api.ownerApproveMemo(mid); load(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
    finally { setOwnerBusy(false); }
  };
  // Executive (MD / Owner) status override on an already-approved memo.
  const doOverride = async (to: 'pending' | 'rejected' | 'draft') => {
    let reason: string | undefined;
    if (to === 'rejected') {
      const r = window.prompt(lang === 'th' ? 'ระบุเหตุผลที่เปลี่ยนเป็น "ไม่อนุมัติ":' : 'Reason for rejecting:', '');
      if (r == null || !r.trim()) return;
      reason = r.trim();
    } else {
      const msg = to === 'pending'
        ? (memo.status === 'rejected'
            ? (lang === 'th' ? 'นำเอกสารที่ไม่อนุมัติกลับมาพิจารณาใหม่ (สถานะ "รออนุมัติ") ? ระบบจะล้างการปฏิเสธเดิมออก' : 'Reopen the rejected memo → pending? The rejection will be cleared.')
            : (lang === 'th' ? 'ยกเลิกการอนุมัติ และส่งเอกสารกลับไปที่สถานะ "รออนุมัติ" ?' : 'Undo approval → back to pending?'))
        : (lang === 'th' ? 'ส่งเอกสารกลับเป็น "ฉบับร่าง" ให้ผู้สร้างแก้ไขใหม่ ? (ลายเซ็นอนุมัติเดิมจะถูกล้าง)' : 'Send back to draft for the creator to edit?');
      if (!window.confirm(msg)) return;
      if (to === 'draft') { const r = window.prompt(lang === 'th' ? 'หมายเหตุถึงผู้สร้าง (ถ้ามี):' : 'Note to the creator (optional):', ''); reason = (r || '').trim() || undefined; }
    }
    setOvBusy(true);
    try { await api.overrideStatus(mid, to, reason); await load(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
    finally { setOvBusy(false); }
  };
  // Edit / add to the rejection reason after it was submitted.
  const doEditReject = async () => {
    const r = window.prompt(lang === 'th' ? 'แก้ไข / เพิ่มเติมเหตุผลการไม่อนุมัติ:' : 'Edit the rejection reason:', rejAppr?.comment || '');
    if (r == null || !r.trim()) return;
    try { await api.updateRejectReason(mid, r.trim()); await load(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
  };
  const doCancel = async () => {
    const reason = window.prompt(lang === 'th'
      ? 'ยกเลิกบันทึกข้อความนี้? ระบบจะส่งอีเมลแจ้งยกเลิก (Reply กลับอีเมลเดิม)\n\nระบุเหตุผลการยกเลิก:'
      : 'Cancel this memo? A cancellation email will be sent (reply to the original thread).\n\nReason:');
    if (reason === null) return; // user pressed Cancel in the prompt
    setCancelBusy(true);
    try { await api.cancelMemo(mid, reason.trim()); load(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
    finally { setCancelBusy(false); }
  };
  const submit = async (approverId?: number) => {
    setSubmitBusy(true);
    try {
      await api.submitMemo(mid, approverId);
      setPick(false);
      load();
    } catch (e: any) {
      // The API interceptor rethrows a plain Error(message), so the code lands in
      // e.message — read both so the friendly branches below actually fire.
      const msg = e?.response?.data?.message || e?.message;
      if (msg === 'CHOOSE_APPROVER') {
        // No first approver configured for this creator — let them choose one.
        const list = await api.approvers().catch(() => []);
        setApproverList(list);
        setChosen(list[0]?.id ? String(list[0].id) : '');
        setPick(true);
      } else if (msg === 'BACKDATE_REASON_REQUIRED') {
        if (window.confirm('เอกสารนี้เป็นการเบิกย้อนหลัง (วันที่ในใบเสร็จเก่ากว่าวันที่ส่งเกิน 24 ชม.)\nต้องระบุ "เหตุผลความจำเป็น" ก่อนส่งอนุมัติ\n\nกด "ตกลง" เพื่อไปแก้ไขและกรอกเหตุผล')) {
          nav(`/memos/edit/${mid}`);
        }
      } else if (msg === 'CATEGORY_NOTE_REQUIRED') {
        if (window.confirm('ประเภทเอกสาร "อื่นๆ" ต้องกรอก "หมายเหตุ (ระบุประเภท)" ก่อนส่งอนุมัติ\n\nกด "ตกลง" เพื่อไปแก้ไขและกรอกหมายเหตุ')) {
          nav(`/memos/edit/${mid}`);
        }
      } else {
        alert(msg || e.message);
      }
    } finally { setSubmitBusy(false); }
  };
  const sentRecips = String(memo?.forwardedTo || '').split(',').map((s: string) => s.trim().toLowerCase()).filter(Boolean);
  const toggleRecip = (email: string) => setRecips((r) => r.includes(email) ? r.filter((x) => x !== email) : [...r, email]);
  const doForward = async () => {
    if (!recips.length) return alert(t('view.forwardDesc'));
    setFwdBusy(true);
    try { await api.forwardMemo(mid, recips); setFwd(false); setRecips([]); load(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
    finally { setFwdBusy(false); }
  };

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (f.size > 10 * 1024 * 1024) { alert(t('view.fileTooBig')); return; }
    setUploading(true);
    try { await api.uploadAttachment(mid, f); await loadAtts(); }
    catch (err: any) { alert(err.message); }
    finally { setUploading(false); if (fileRef.current) fileRef.current.value = ''; }
  };
  const del = async (attId: number) => {
    if (!confirm(t('view.delFileConfirm'))) return;
    try { await api.deleteAttachment(mid, attId); await loadAtts(); } catch (e: any) { alert(e.message); }
  };
  // Per-item attachments
  const onPickItem = async (file: File | undefined, itemId: number) => {
    if (!file) return;
    if (file.size > 10 * 1024 * 1024) { alert(t('view.fileTooBig')); return; }
    setItemUploading(itemId);
    try { await api.uploadAttachment(mid, file, itemId); await loadAtts(); }
    catch (e: any) { alert(e?.response?.data?.message || e.message); }
    finally { setItemUploading(null); }
  };
  const attsForItem = (itemId: number) => atts.filter((a: any) => a.itemId === itemId);
  const memoAtts = atts.filter((a: any) => !a.itemId); // memo-level only (not tied to a line item)
  // Chips + "attach" control for a single line item (files, preview, save, delete).
  const itemFiles = (it: any) => {
    const files = attsForItem(it.id);
    if (!canAttach && files.length === 0) return null;
    return (
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        {files.map((a: any) => (
          <span key={a.id} className="inline-flex items-center gap-1.5 rounded-md bg-slate-100 px-2 py-1 text-[11.5px] text-slate-700">
            📎<span className="max-w-[150px] truncate align-middle" title={a.filename}>{a.filename}</span>
            {canPreview(a.mimeType) && <button className="text-ocean hover:underline" onClick={() => openPreview(a)}>{lang === 'th' ? 'ดูตัวอย่าง' : 'Preview'}</button>}
            <button className="text-ocean hover:underline" onClick={() => api.downloadAttachment(mid, a.id, a.filename)}>{lang === 'th' ? 'บันทึก' : 'Save'}</button>
            {canAttach && <button className="text-rose-500 hover:text-rose-700" title={lang === 'th' ? 'ลบ' : 'Delete'} onClick={() => del(a.id)}>✕</button>}
          </span>
        ))}
        {canAttach && (
          <label className="inline-flex items-center gap-1 rounded-md border border-dashed border-ocean/50 text-ocean px-2 py-1 text-[11.5px] cursor-pointer hover:bg-ocean-light">
            {itemUploading === it.id ? (lang === 'th' ? 'กำลังแนบ…' : 'Uploading…') : (lang === 'th' ? '+ แนบไฟล์' : '+ Attach')}
            <input type="file" className="hidden" disabled={itemUploading === it.id} onChange={(e) => onPickItem(e.target.files?.[0], it.id)} />
          </label>
        )}
      </div>
    );
  };

  const steps: any[] = [
    { c: '#1a9d5a', t: t('view.stepCreate'), w: memo.creatorName, d: memo.createdAt },
    ...(memo.submittedAt ? [{ c: '#1a9d5a', t: t('view.stepSubmit'), w: memo.creatorName, d: memo.submittedAt }] : []),
    ...approvals.map((a: any) => ({
      c: a.status === 'approve' ? '#1a9d5a' : a.status === 'hold' ? '#d97706' : '#d23c3c',
      t: `${roleLabel(a.approverRole)} ${a.status === 'approve' ? t('view.stepApprove') : a.status === 'hold' ? t('view.stepHold') : t('view.stepReject')}`,
      w: a.approverName, d: a.approvedAt, cm: a.comment,
    })),
    ...(['pending_manager', 'pending_hrmd', 'pending_fc'].includes(memo.status)
      ? [{
          c: '#b9c4cc',
          // Label the pending step by the ACTUAL approver's role, e.g.
          // "รอกรรมการผู้จัดการอนุมัติ" — never a fixed "ผจก.แผนก".
          t: memo.currentApproverRole
            ? `${lang === 'th' ? 'รอ' : 'Awaiting '}${roleLabel(memo.currentApproverRole)}${lang === 'th' ? 'อนุมัติ' : ' approval'}`
            : t('view.waitManager'),
          w: memo.currentApproverName,
          d: null,
        }]
      : []),
    ...(memo.status === 'pending_executive' ? [{ c: '#b9c4cc', t: t('view.waitExecutive'), w: memo.currentApproverName, d: null }] : []),
  ];

  return (
    <>
      <div className="flex items-start justify-between gap-3 mb-5 flex-wrap">
        <div className="min-w-0">
          <h2 className="text-xl font-bold break-words">{memo.subject}</h2>
          <p className="text-gray-500 text-[12.5px]">{memo.memoNo || t('view.draft')} · {memo.companyCode}/{memo.deptCode} · {t('view.from')} {memo.fromName}</p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button className="btn btn-ghost !py-1.5" onClick={() => (backTo ? nav(backTo) : nav(-1))}>{t('common.back')}</button>
          {prevId != null && <button className="btn btn-ghost !py-1.5" onClick={() => goMemo(prevId)} title={lang === 'th' ? 'ฉบับก่อนหน้า' : 'Previous'}>← {lang === 'th' ? 'ก่อนหน้า' : 'Prev'}</button>}
          {nextId != null && <button className="btn btn-primary !py-1.5" onClick={() => goMemo(nextId)} title={lang === 'th' ? 'ดูฉบับถัดไป' : 'Next'}>{lang === 'th' ? 'ถัดไป' : 'Next'} →</button>}
        </div>
      </div>
      {queue.length > 1 && qIdx >= 0 && (
        <div className="-mt-3 mb-4 text-[12.5px] text-slate-400">{lang === 'th' ? `ฉบับที่ ${qIdx + 1} จาก ${queue.length} ในรายการ` : `${qIdx + 1} of ${queue.length} in list`}</div>
      )}

      <div className="grid lg:grid-cols-[minmax(0,1fr)_320px] gap-5">
        <div className="card p-4 sm:p-6 min-w-0">
          <div className="flex items-center gap-2 flex-wrap"><StatusTag s={memo.status} />
            {memo.onHold && isOpen && <span className="inline-flex items-center rounded-full bg-amber-100 text-amber-800 text-[12px] font-semibold px-2.5 py-1">{t('view.onHoldBadge')}</span>}
            <span className="text-gray-400 text-xs">{t('view.dateLabel')} {fmtDay(memo.date, lang)}</span></div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 mt-4 text-sm">
            <div><span className="text-gray-500">{t('view.from')}:</span> {memo.fromName}</div>
            <div><span className="text-gray-500">{t('view.dept')}:</span> {memo.deptName}</div>
            <div><span className="text-gray-500">{t('form.category')}:</span> {memo.category ? t('form.' + (CAT_KEY[memo.category] || 'catOther')) : '—'}{memo.category === 'other' && memo.categoryNote ? ` — ${memo.categoryNote}` : ''}</div>
            <div><span className="text-gray-500">{t('form.neededDate')}:</span> {memo.neededDate ? fmtDay(memo.neededDate, lang) : '—'}</div>
            <div className="sm:col-span-2"><span className="text-gray-500">{t('view.attachmentNote')}:</span> {memo.attachment || '—'}</div>
          </div>
          <div className="whitespace-pre-wrap [overflow-wrap:anywhere] bg-gray-50 border border-gray-200 rounded-lg p-4 mt-4 text-sm leading-7 min-h-[200px]">{memo.detail}</div>

          {items.length > 0 && (
            <div className="mt-5">
              <div className="font-bold text-ocean-dark text-sm mb-2">{t('items.title')}</div>
              {canItemSelect && (
                <div className="mb-2.5 rounded-lg border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-[12.5px] text-indigo-900">
                  {lang === 'th'
                    ? `✔ ติ๊กช่องหน้ารายการที่ "ไม่อนุมัติ" (รายการที่ติ๊กจะถูกขีดทิ้งและไม่คิดยอด) จากนั้นกด "อนุมัติ"${exclSel.length ? ` · เลือกไม่อนุมัติ ${exclSel.length} รายการ` : ''}`
                    : `Tick the items to reject, then press Approve.${exclSel.length ? ` (${exclSel.length} selected)` : ''}`}
                </div>
              )}

              {/* Mobile: stacked cards so price + total are always visible without scrolling */}
              <div className="sm:hidden flex flex-col gap-2.5">
                {items.map((it: any, i: number) => (
                  <div key={i} className={'rounded-xl border p-3 ' + (isStruck(it) ? 'border-rose-200 bg-rose-50/40' : 'border-slate-200 bg-surface')}>
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex items-start gap-2">
                        {canItemSelect && <input type="checkbox" className="mt-0.5 h-4 w-4 accent-rose-500 shrink-0" checked={exclSel.includes(it.id)} onChange={() => toggleExcl(it.id)} title={lang === 'th' ? 'ไม่อนุมัติรายการนี้' : 'Reject this item'} />}
                        <div className="min-w-0">
                          <div className={'font-semibold text-[13.5px] [overflow-wrap:anywhere] ' + (isStruck(it) ? 'text-slate-400 line-through' : 'text-ink')}><span className="text-slate-400 mr-1">{i + 1}.</span>{it.name}{it.excluded && <span className="ml-1.5 align-middle rounded bg-rose-100 text-rose-700 text-[10px] font-bold px-1.5 py-0.5 no-underline">ไม่อนุมัติ</span>}</div>
                          {it.detail && <div className={'text-[12px] mt-0.5 [overflow-wrap:anywhere] ' + (isStruck(it) ? 'text-slate-300 line-through' : 'text-slate-500')}>{it.detail}</div>}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[10.5px] text-slate-400">{t('items.colAmount')}</div>
                        <div className={'font-extrabold text-[14px] whitespace-nowrap ' + (isStruck(it) ? 'text-slate-400 line-through' : 'text-ocean-dark')}>฿{money(it.lineTotal ?? lineNetOf(it))}</div>
                      </div>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-x-4 gap-y-0.5 text-[12px] text-slate-600">
                      <span><span className="text-slate-400">{t('items.colQty')}:</span> {money(it.qty)} {it.unit || ''}</span>
                      <span><span className="text-slate-400">{t('items.colUnitPrice')}:</span> ฿{money(it.unitPrice)}</span>
                      {Number(it.discount) ? <span className="text-rose-600"><span className="text-slate-400">{lang === 'th' ? 'ส่วนลด' : 'Disc.'}:</span> -฿{money(it.discount)}</span> : null}
                      {Number(it.taxRate) ? <span><span className="text-slate-400">{lang === 'th' ? 'ภาษี' : 'Tax'}:</span> {money(it.taxRate)}%</span> : null}
                    </div>
                    {itemFiles(it)}
                  </div>
                ))}
              </div>

              <div className="hidden sm:block overflow-x-auto">
                <table className="w-full text-[13px] min-w-[620px]">
                  <thead>
                    <tr className="bg-sand text-slate-500 text-[11px] uppercase tracking-wide">
                      <th className="text-left px-3 py-2 w-8">#</th>
                      <th className="text-left px-3 py-2">{t('items.colItem')}</th>
                      <th className="text-right px-3 py-2">{t('items.colQty')}</th>
                      <th className="text-left px-3 py-2">{t('items.colUnit')}</th>
                      <th className="text-right px-3 py-2">{t('items.colUnitPrice')}</th>
                      <th className="text-right px-3 py-2">{lang === 'th' ? 'ส่วนลด' : 'Disc.'}</th>
                      <th className="text-right px-3 py-2">{lang === 'th' ? 'ภาษี %' : 'Tax %'}</th>
                      <th className="text-right px-3 py-2">{t('items.colAmount')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((it: any, i: number) => {
                      const files = itemFiles(it);
                      return (
                      <Fragment key={i}>
                      <tr className={'border-t border-slate-200/70 ' + (isStruck(it) ? 'bg-rose-50/40' : '')}>
                        <td className="px-3 py-2 text-slate-400 align-top">{i + 1}</td>
                        <td className="px-3 py-2">
                          <div className="flex items-start gap-2">
                            {canItemSelect && <input type="checkbox" className="mt-0.5 h-4 w-4 accent-rose-500 shrink-0" checked={exclSel.includes(it.id)} onChange={() => toggleExcl(it.id)} title={lang === 'th' ? 'ไม่อนุมัติรายการนี้' : 'Reject this item'} />}
                            <div className="min-w-0">
                              <div className={'font-medium ' + (isStruck(it) ? 'text-slate-400 line-through' : 'text-ink')}>{it.name}{it.excluded && <span className="ml-1.5 align-middle rounded bg-rose-100 text-rose-700 text-[10px] font-bold px-1.5 py-0.5 no-underline">ไม่อนุมัติ</span>}</div>
                              {it.detail && <div className={'text-[12px] mt-0.5 ' + (isStruck(it) ? 'text-slate-300 line-through' : 'text-slate-500')}>{it.detail}</div>}
                            </div>
                          </div>
                        </td>
                        <td className={'px-3 py-2 text-right align-top ' + (isStruck(it) ? 'text-slate-400 line-through' : '')}>{money(it.qty)}</td>
                        <td className={'px-3 py-2 align-top ' + (isStruck(it) ? 'text-slate-400 line-through' : '')}>{it.unit || '—'}</td>
                        <td className={'px-3 py-2 text-right align-top ' + (isStruck(it) ? 'text-slate-400 line-through' : '')}>{money(it.unitPrice)}</td>
                        <td className={'px-3 py-2 text-right align-top ' + (isStruck(it) ? 'text-slate-400 line-through' : 'text-rose-600')}>{Number(it.discount) ? '-' + money(it.discount) : '—'}</td>
                        <td className={'px-3 py-2 text-right align-top ' + (isStruck(it) ? 'text-slate-400 line-through' : '')}>{Number(it.taxRate) ? money(it.taxRate) + '%' : '—'}</td>
                        <td className={'px-3 py-2 text-right font-semibold whitespace-nowrap align-top ' + (isStruck(it) ? 'text-slate-400 line-through' : 'text-ocean-dark')}>{money(it.lineTotal ?? lineNetOf(it))}</td>
                      </tr>
                      {files && (
                        <tr className="bg-slate-50/40">
                          <td></td>
                          <td colSpan={7} className="px-3 pb-2.5 pt-0">{files}</td>
                        </tr>
                      )}
                      </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="mt-3 flex justify-end">
                <div className="min-w-[260px]">
                  <div className="flex justify-between gap-8 text-[13px]"><span className="text-slate-500">{t('items.subtotal')}</span><span className="font-semibold">฿{money(subtotal)}</span></div>
                  {totalLineDiscount > 0 && <div className="flex justify-between gap-8 text-[13px] mt-1"><span className="text-slate-500">{lang === 'th' ? 'ส่วนลดรายรายการ' : 'Line discounts'}</span><span className="font-semibold text-rose-600">-฿{money(totalLineDiscount)}</span></div>}
                  {memoDiscount > 0 && <div className="flex justify-between gap-8 text-[13px] mt-1"><span className="text-slate-500">{lang === 'th' ? 'ส่วนลดรวม' : 'Total discount'}</span><span className="font-semibold text-rose-600">-฿{money(memoDiscount)}</span></div>}
                  {vatAmount > 0 && <div className="flex justify-between gap-8 text-[13px] mt-1"><span className="text-slate-500">{lang === 'th' ? 'ภาษีรวม' : 'Total tax'}</span><span className="font-semibold">฿{money(vatAmount)}</span></div>}
                  <div className="flex justify-between gap-8 items-baseline mt-2 pt-2 border-t border-slate-200">
                    <span className="text-slate-500 text-xs">{memo.actualAmount != null ? (lang === 'th' ? 'ยอดอนุมัติ (งบประมาณการ)' : 'Approved estimate') : t('items.grandTotal')}</span>
                    <span className={'font-extrabold ' + (memo.actualAmount != null ? 'text-base text-slate-500' : 'text-xl text-ocean-dark')}>฿{money(grandTotal)}</span>
                  </div>
                  {memo.actualAmount != null && (
                    <>
                      <div className="flex justify-between gap-8 items-baseline mt-1">
                        <span className="text-slate-500 text-xs">{lang === 'th' ? 'ยอดใช้จริง' : 'Actual used'}</span>
                        <span className="text-xl font-extrabold text-ocean-dark">฿{money(memo.actualAmount)}</span>
                      </div>
                      <div className="flex justify-between gap-8 text-[12.5px] mt-1">
                        <span className="text-slate-400">{memo.actualAmount <= grandTotal ? (lang === 'th' ? 'คืนเงิน' : 'Refund') : (lang === 'th' ? 'เบิกเพิ่ม' : 'Over budget')}</span>
                        <span className={memo.actualAmount <= grandTotal ? 'font-semibold text-emerald-600' : 'font-semibold text-amber-600'}>฿{money(Math.abs(grandTotal - memo.actualAmount))}</span>
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}

          <div className="mt-6">
            <div className="font-bold text-ocean-dark text-sm mb-3">{t('sign.title')}</div>
            <div className={`grid grid-cols-1 gap-4 ${memo.ownerRequired ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}>
              {[
                { role: t('sign.manager'), a: mgrAppr, pend: pendMgr, fallback: mgrFallback, sig: null as string | null },
                { role: t('sign.hrm'), a: hrmAppr, pend: pendHrm, fallback: null, sig: null as string | null },
                { role: t('sign.md'), a: mdAppr, pend: pendMd, fallback: null, sig: '/md-signature.png' },
                ...(memo.ownerRequired ? [{
                  role: t('sign.owner'),
                  a: ownerAppr,
                  pend: (isExecStep ? 'นายต่อพงษ์ วงศ์เสถียรชัย' : null),
                  fallback: (memo.ownerApprovedName || null),
                  sig: '/owner-signature.png' as string | null,
                }] : []),
              ].map((c: any, i: number) => {
                const signedName = c.a?.approverName || c.fallback; // name that sits on the line
                return (
                <div key={i} className="bg-surface rounded-xl shadow-neu-sm p-4 text-center">
                  <div className="h-11 flex items-end justify-center">
                    {c.sig && (c.a || (c.role === t('sign.owner') && memo.ownerApprovedName))
                      ? <img src={c.sig} alt="" className="max-h-11 max-w-[80%] object-contain" />
                      : signedName
                        ? <span className="text-[15px] text-[#22206a] italic pb-1">{signedName}</span>
                        : null}
                  </div>
                  <div className="border-t border-dashed border-slate-300 mx-3 mb-2" />
                  {signedName
                    ? <div className="text-[13px] font-semibold min-h-[16px]">{signedName}</div>
                    : c.pend
                      ? <div className="text-[13px] font-medium text-slate-400 min-h-[16px]">{c.pend}</div>
                      : <div className="text-[13px] font-semibold min-h-[16px]">—</div>}
                  <div className="text-slate-400 text-[11.5px]">{c.role}</div>
                  <div className="text-slate-400 text-[11px]">{c.a?.approvedAt ? fmtDate(c.a.approvedAt, lang) : (c.pend ? (lang === 'th' ? 'รออนุมัติ' : 'Pending') : '—')}</div>
                </div>
              ); })}
            </div>
          </div>

          {(() => {
            const pendingStatuses = ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'];
            if (!pendingStatuses.includes(memo.status) || !memo.submittedAt) return null;
            // Count from when the memo ARRIVED at the current approver (last approval),
            // not the original submission — otherwise a memo that just reached the MD
            // would wrongly show as overdue.
            const approvedTimes = (approvals || []).filter((a: any) => a.status === 'approve' && a.approvedAt).map((a: any) => new Date(a.approvedAt).getTime());
            const arrivedAt = approvedTimes.length ? Math.max(...approvedTimes) : new Date(memo.submittedAt).getTime();
            const hrs = (Date.now() - arrivedAt) / 36e5;
            if (hrs < 48) return null;
            const days = Math.floor(hrs / 24);
            const esc = !!memo.escalatedAt;
            return (
              <div className={`mt-5 rounded-xl border p-4 ${esc ? 'border-red-300 bg-red-50' : 'border-amber-200 bg-amber-50'}`}>
                <div className={`flex items-center gap-2 font-bold text-[13.5px] ${esc ? 'text-red-700' : 'text-amber-700'}`}>
                  {esc ? '🚨' : '⏰'} {lang === 'th'
                    ? (esc ? 'ค้างอนุมัติเกินกำหนด — แจ้งผู้บริหารแล้ว' : 'เอกสารค้างรออนุมัติ')
                    : (esc ? 'Overdue — escalated to executives' : 'Awaiting approval too long')}
                </div>
                <p className={`text-[12.5px] mt-1 ${esc ? 'text-red-700/80' : 'text-amber-700/80'}`}>
                  {lang === 'th'
                    ? <>ค้างอยู่ที่ <b>{memo.currentApproverName || '—'}</b> มาแล้ว <b>{days} วัน ({Math.floor(hrs)} ชม.)</b>
                        {memo.reminderCount ? <> · ส่งอีเมลเตือนแล้ว <b>{memo.reminderCount}</b> ครั้ง</> : null}</>
                    : <>Pending with <b>{memo.currentApproverName || '—'}</b> for <b>{days} day(s)</b>
                        {memo.reminderCount ? <> · {memo.reminderCount} reminder(s) sent</> : null}</>}
                </p>
              </div>
            );
          })()}

          {memo.editNote && (
            <div className="mt-5 rounded-xl border border-amber-200 bg-amber-50 p-4">
              <div className="flex items-center gap-2 text-amber-700 font-bold text-[13.5px]">✏️ {lang === 'th' ? 'หมายเหตุการแก้ไขล่าสุด' : 'Latest edit note'}</div>
              <p className="text-[12.5px] text-amber-800 mt-1">{memo.editNote}</p>
            </div>
          )}

          {memo.reviewEligible && (canReview || memo.reviewedByMarcom) && (
            <div className="mt-5 rounded-xl border border-sky-200 bg-sky-50 p-4">
              {canReview && !memo.reviewedByMarcom ? (
                <label className="flex items-center gap-3 cursor-pointer select-none">
                  <input type="checkbox" checked={false} onChange={confirmReview} className="w-5 h-5 accent-sky-600" />
                  <span className="text-[13.5px] font-bold text-sky-800">
                    {lang === 'th' ? 'กดเพื่อยืนยันว่า ตรวจแล้วโดย นางสาวปวีณา ฤทธยานนท์' : 'Confirm: reviewed by Paweena Ritthayanon'}
                  </span>
                </label>
              ) : (
                <div className="flex items-center gap-2 text-sky-800 font-bold text-[13.5px]">
                  <input type="checkbox" checked readOnly disabled className="w-5 h-5 accent-sky-600" />
                  ✅ {lang === 'th' ? 'ตรวจแล้วโดย นางสาวปวีณา ฤทธยานนท์' : 'Reviewed by Paweena Ritthayanon'}
                  <span className="text-[11px] text-sky-500 font-normal">🔒 {lang === 'th' ? 'ยืนยันแล้ว' : 'confirmed'}</span>
                </div>
              )}
              {memo.reviewedByMarcom && memo.reviewedByMarcomAt && (
                <p className="text-[11.5px] text-sky-600 mt-1 ml-8">{fmtDate(memo.reviewedByMarcomAt, lang)}</p>
              )}
            </div>
          )}

          {memo.backdated && (
            <div className="mt-5 rounded-xl border border-rose-200 bg-rose-50 p-4">
              <div className="flex items-center gap-2 text-rose-700 font-bold text-[13.5px]">
                🚩 {lang === 'th' ? 'เอกสารขออนุมัติย้อนหลัง (Backdated)' : 'Backdated request'}
              </div>
              <p className="text-[12.5px] text-rose-700/80 mt-1">
                {memo.expenseDate
                  ? <>{lang === 'th' ? 'วันที่ในใบเสร็จ/บิล' : 'Receipt date'}: <b>{fmtDate(memo.expenseDate, lang)}</b></>
                  : <>{lang === 'th' ? 'วันที่บนหัวเอกสาร' : 'Document date'}: <b>{memo.date ? fmtDate(memo.date, lang) : '—'}</b></>}
                {' · '}{lang === 'th' ? 'วันที่ส่งเอกสาร' : 'Submitted'}: <b>{memo.submittedAt ? fmtDate(memo.submittedAt, lang) : '—'}</b>
              </p>
              {memo.backdateReason ? (
                <p className="text-[12.5px] text-rose-800 mt-2 bg-white/60 rounded-lg px-3 py-2">
                  <b>{lang === 'th' ? 'เหตุผลความจำเป็น:' : 'Reason:'}</b> {memo.backdateReason}
                </p>
              ) : (
                <p className="text-[12.5px] text-rose-700/70 mt-2 bg-white/60 rounded-lg px-3 py-2 italic">
                  {lang === 'th'
                    ? 'เอกสารเดิมก่อนเริ่มใช้ระบบควบคุมย้อนหลัง — ไม่ได้ระบุเหตุผลความจำเป็นไว้'
                    : 'Legacy memo — submitted before backdate control, no reason recorded'}
                </p>
              )}
            </div>
          )}

          {['budget', 'advance'].includes(memo.category) && (memo.status === 'approved' || memo.overBudget) && (isCreator || user?.role === 'admin') && (() => {
            const estimate = grandTotal;
            const actual = memo.actualAmount;
            const settled = actual != null;
            const over = settled && actual > estimate;
            const diff = settled ? estimate - actual : 0;
            const overPending = memo.overBudget && memo.status !== 'approved';
            const canClose = memo.status === 'approved' && settled && !overPending && !memo.forwardedAt;
            return (
              <div className="mt-6 card !shadow-none border border-indigo-100 bg-indigo-50/40 p-5">
                <div className="flex items-center gap-2 mb-3">
                  <span className="text-[13px] font-bold text-indigo-700">📊 {lang === 'th' ? 'สรุปการใช้งบประมาณ (งบประมาณการ)' : 'Budget settlement'}</span>
                </div>
                <div className="flex justify-between text-[13.5px] py-1.5 border-b border-dashed border-indigo-200/70">
                  <span className="text-slate-500">{lang === 'th' ? 'งบประมาณการ (ที่อนุมัติ)' : 'Approved estimate'}</span>
                  <span className="font-bold">฿{money(estimate)}</span>
                </div>
                {overPending ? (
                  <div className="flex justify-between text-[13.5px] py-2.5">
                    <span className="text-slate-500">{lang === 'th' ? 'ยอดใช้จริง' : 'Actual used'}</span>
                    <span className="font-bold">฿{money(actual || 0)}</span>
                  </div>
                ) : (
                  <div className="py-2">
                    <div className="text-slate-500 text-[13px] mb-1.5">{lang === 'th' ? 'กรอกรายการใช้จริง (ระบบรวมยอดให้อัตโนมัติ)' : 'Enter actual usage items'}</div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-[12.5px]">
                        <thead><tr className="text-slate-400">
                          <th className="text-left font-semibold px-1 py-1">{lang === 'th' ? 'รายการ' : 'Item'}</th>
                          <th className="text-right font-semibold px-1 py-1 w-16">{lang === 'th' ? 'จำนวน' : 'Qty'}</th>
                          <th className="text-right font-semibold px-1 py-1 w-24">{lang === 'th' ? 'ราคา/หน่วย' : 'Unit'}</th>
                          <th className="text-right font-semibold px-1 py-1 w-24">{lang === 'th' ? 'รวม' : 'Total'}</th>
                          <th className="w-6" />
                        </tr></thead>
                        <tbody>
                          {actRows.map((r, i) => (
                            <tr key={i}>
                              <td className="px-1 py-1"><input className="input !py-1 text-[12.5px]" value={r.name} onChange={(e) => setActRows((xs) => xs.map((x, idx) => idx === i ? { ...x, name: e.target.value } : x))} /></td>
                              <td className="px-1 py-1"><input className="input !py-1 text-right text-[12.5px]" type="number" min="0" value={r.qty} onChange={(e) => setActRows((xs) => xs.map((x, idx) => idx === i ? { ...x, qty: e.target.value } : x))} /></td>
                              <td className="px-1 py-1"><input className="input !py-1 text-right text-[12.5px]" type="number" min="0" value={r.unitPrice} onChange={(e) => setActRows((xs) => xs.map((x, idx) => idx === i ? { ...x, unitPrice: e.target.value } : x))} /></td>
                              <td className="px-1 py-1 text-right font-semibold text-ocean-dark whitespace-nowrap">{money((Number(r.qty) || 0) * (Number(String(r.unitPrice).replace(/,/g, '')) || 0))}</td>
                              <td className="px-1 py-1 text-center"><button type="button" className="text-red-400 hover:text-red-600 text-base leading-none" onClick={() => setActRows((xs) => xs.filter((_, idx) => idx !== i))}>×</button></td>
                            </tr>
                          ))}
                          {actRows.length === 0 && <tr><td colSpan={5} className="text-center text-slate-400 py-2">{lang === 'th' ? 'กด "เพิ่มรายการ" เพื่อเริ่ม' : 'Add a row to start'}</td></tr>}
                        </tbody>
                      </table>
                    </div>
                    <div className="flex items-center justify-between mt-2">
                      <button type="button" className="btn btn-ghost !py-1 text-[12.5px]" onClick={() => setActRows((xs) => [...xs, { name: '', qty: 1, unitPrice: '' }])}>+ {lang === 'th' ? 'เพิ่มรายการ' : 'Add row'}</button>
                      <div className="text-[13px]">{lang === 'th' ? 'รวมใช้จริง' : 'Total'}: <span className="font-bold text-ocean-dark">฿{money(actTotal)}</span></div>
                    </div>
                    <button className="btn btn-primary !py-1.5 mt-2 w-full" onClick={settle} disabled={settleBusy || actRows.length === 0}>{lang === 'th' ? 'บันทึกยอดใช้จริง & คำนวณ' : 'Save & calculate'}</button>
                  </div>
                )}
                {settled && (
                  <div className={'rounded-xl px-4 py-3 mt-1 flex items-center justify-between text-[13.5px] ' + (over ? 'bg-amber-100 text-amber-800' : 'bg-emerald-100 text-emerald-800')}>
                    <span className="font-bold">
                      {over
                        ? `${lang === 'th' ? 'เบิกเพิ่ม' : 'Over budget'} ฿${money(-diff)}`
                        : `${lang === 'th' ? 'คืนเงิน' : 'Refund'} ฿${money(diff)}`}
                    </span>
                    <span className="text-[12px] font-medium">
                      {overPending
                        ? (lang === 'th' ? 'รออนุมัติส่วนเกิน…' : 'Awaiting over-budget approval…')
                        : over
                          ? (lang === 'th' ? 'อนุมัติส่วนเกินแล้ว' : 'Over-budget approved')
                          : (lang === 'th' ? 'พร้อมส่งปิดงาน' : 'Ready to close')}
                    </span>
                  </div>
                )}
                {overPending && (
                  <p className="text-[12px] text-amber-700 mt-2">{lang === 'th' ? 'ใช้จริงเกินงบที่อนุมัติ — ระบบส่งขออนุมัติส่วนเกินให้แล้ว เมื่ออนุมัติจึงจะส่งปิดงานได้' : 'Sent for over-budget approval; close once approved.'}</p>
                )}
                {!settled && (
                  <p className="text-[12px] text-slate-500 mt-1">{lang === 'th' ? 'กรอกยอดใช้จริงแล้วกด "คำนวณ" ระบบจะสรุปคืนเงิน/เบิกเพิ่มให้อัตโนมัติ ก่อนส่งปิดงาน' : ''}</p>
                )}
                {canClose && <p className="text-[12px] text-emerald-700 mt-2">{lang === 'th' ? '✓ พร้อมแล้ว — กดปุ่ม "ส่งปิดงาน" ด้านล่างเพื่อปิดงาน' : ''}</p>}
              </div>
            );
          })()}

          <div className="flex gap-2.5 mt-5 flex-wrap">
            {canApprove && <>
              <button className="btn btn-green" onClick={() => { setComment(''); setModal('approve'); }}>{t('view.approve')}</button>
              <button className="btn bg-amber-400 text-amber-950 hover:bg-amber-500" onClick={() => { setComment(''); setModal('hold'); }}>{t('view.hold')}</button>
              <button className="btn btn-red" onClick={() => setModal('reject')}>{t('view.reject')}</button>
            </>}
            {isCreator && memo.status === 'draft' && <>
              <button className="btn btn-primary" onClick={() => submit()} disabled={submitBusy}>{t('view.submit')}</button>
              <button className="btn btn-ghost" onClick={() => nav(`/memos/edit/${mid}`)}>{t('view.edit')}</button>
            </>}
            {isCreator && ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'].includes(memo.status) && (
              <button className="btn btn-ghost" onClick={() => nav(`/memos/edit/${mid}`)}>{t('view.edit')}</button>
            )}
            {/* The current approver (e.g. the department head a memo is waiting on) may
                edit the requested details in place, then approve. */}
            {!isCreator && memo.currentApproverId === user?.id && ['pending_manager', 'pending_hrmd', 'pending_fc', 'pending_executive'].includes(memo.status) && (
              <button className="btn btn-ghost" onClick={() => nav(`/memos/edit/${mid}`)}>{lang === 'th' ? 'แก้ไขรายละเอียด' : 'Edit details'}</button>
            )}
            {memo.memoNo && <button className="btn btn-ghost" onClick={openPdfPreview} disabled={pdfBusy}>{pdfBusy ? (lang === 'th' ? 'กำลังเปิด…' : 'Opening…') : (lang === 'th' ? 'ดูตัวอย่าง PDF' : 'Preview PDF')}</button>}
            {memo.memoNo && <button className="btn btn-ghost" onClick={() => api.openPdf(mid, memo.memoNo).catch((e) => alert(e.message))}>{t('view.downloadPdf')}</button>}
            <button className="btn btn-ghost" onClick={openSubstitute}>{lang === 'th' ? 'ออกใบแทน' : 'Receipt substitute'}</button>
            {memo.status === 'approved' && (isCreator || ['admin', 'md', 'owner'].includes(user?.role || '')) && !memo.forwardedAt &&
              <button className="btn btn-primary" onClick={() => setFwd(true)}>{t('view.forwardClose')}</button>}
            {memo.status === 'approved' && (isCreator || ['admin', 'md', 'owner'].includes(user?.role || '')) && memo.forwardedAt &&
              <button className="btn btn-ghost" onClick={() => setFwd(true)}>{lang === 'th' ? 'ส่งปิดงานเพิ่ม / ส่งอัปเดต' : 'Close to more / resend'}</button>}
            {isCreator && memo.status === 'approved' &&
              <button className="btn btn-ghost" onClick={() => nav(`/memos/edit/${mid}`)}>{t('view.edit')}</button>}
            {memo.status === 'approved' && (isCreator || user?.role === 'admin') &&
              <button className="btn btn-red" onClick={doCancel} disabled={cancelBusy}>{cancelBusy ? (lang === 'th' ? 'กำลังยกเลิก…' : 'Cancelling…') : (lang === 'th' ? 'ยกเลิก Memo' : 'Cancel memo')}</button>}
            {memo.ownerPending && (user?.role === 'owner' || user?.role === 'admin') &&
              <button className="btn btn-primary" onClick={doOwnerApprove} disabled={ownerBusy}>{ownerBusy ? (lang === 'th' ? 'กำลังลงนาม…' : 'Signing…') : (lang === 'th' ? 'อนุมัติ / ลงนาม (Owner)' : 'Approve / sign (Owner)')}</button>}
            {canEditReject &&
              <button className="btn btn-ghost" onClick={doEditReject}>{lang === 'th' ? 'แก้ไข/เพิ่มเหตุผลไม่อนุมัติ' : 'Edit rejection reason'}</button>}
            {memo.status === 'rejected' && (user?.role === 'md' || user?.role === 'owner') &&
              <button className="btn bg-amber-400 text-amber-950 hover:bg-amber-500" onClick={() => doOverride('pending')} disabled={ovBusy}>{lang === 'th' ? 'นำกลับมาพิจารณาใหม่ (รออนุมัติ)' : 'Reopen → pending'}</button>}
          </div>
          {/* Executive status override — MD / Owner can revise an approved memo. */}
          {(user?.role === 'md' || user?.role === 'owner') && memo.status === 'approved' && (
            <div className="mt-4 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3.5">
              <div className="text-[12.5px] font-semibold text-indigo-900 mb-2">{lang === 'th' ? 'แก้ไขสถานะ (ผู้บริหาร)' : 'Change status (executive)'}</div>
              <div className="flex gap-2.5 flex-wrap">
                <button className="btn bg-amber-400 text-amber-950 hover:bg-amber-500 !py-1.5 text-[13px]" onClick={() => doOverride('pending')} disabled={ovBusy}>{lang === 'th' ? 'ยกเลิกการอนุมัติ → รออนุมัติ' : 'Undo approval'}</button>
                <button className="btn btn-red !py-1.5 text-[13px]" onClick={() => doOverride('rejected')} disabled={ovBusy}>{lang === 'th' ? 'เปลี่ยนเป็นไม่อนุมัติ' : 'Change to rejected'}</button>
                <button className="btn btn-ghost !py-1.5 text-[13px]" onClick={() => doOverride('draft')} disabled={ovBusy}>{lang === 'th' ? 'ส่งกลับเป็นฉบับร่าง' : 'Send back to draft'}</button>
              </div>
            </div>
          )}
          {memo.forwardedAt && (
            <div className="mt-3 inline-flex items-center gap-2 rounded-lg bg-emerald-50 text-emerald-700 text-[12.5px] px-3 py-2">
              ✓ {t('view.forwardedTo')}: {memo.forwardedTo} · {fmtDate(memo.forwardedAt, lang)}
            </div>
          )}
        </div>

        <div className="flex flex-col gap-4 min-w-0">
          <div className="card p-5 min-w-0">
            <div className="font-bold text-ocean-dark text-sm mb-3">{t('view.attachments')} ({memoAtts.length})</div>
            {memoAtts.length === 0 && <p className="text-gray-400 text-[13px] mb-2">{t('view.noAttachments')}</p>}
            {memoAtts.map((a) => (
              <div key={a.id} className="flex items-center justify-between py-1.5 border-b border-dashed border-gray-200 last:border-0 text-[13px]">
                <button className="text-ocean hover:underline text-left truncate mr-2" title={a.filename}
                  onClick={() => api.downloadAttachment(mid, a.id, a.filename)}>
                  📎 {a.filename}
                </button>
                <span className="flex items-center gap-2 shrink-0">
                  {canPreview(a.mimeType) && <button className="text-ocean text-xs hover:underline" onClick={() => openPreview(a)}>{t('view.preview')}</button>}
                  <span className="text-gray-400 text-[11px]">{fmtSize(a.size)}</span>
                  {canAttach && <button className="text-red-500 text-xs" onClick={() => del(a.id)}>{t('view.del')}</button>}
                </span>
              </div>
            ))}
            {canAttach && (
              <div className="mt-3">
                {memo.status === 'approved' && (
                  <p className="text-emerald-600 text-[11.5px] mb-1.5">{t('view.attachAfterClose')}</p>
                )}
                {canEditReject && (
                  <p className="text-rose-600 text-[11.5px] mb-1.5">{lang === 'th' ? 'แนบไฟล์ประกอบการไม่อนุมัติ (ส่งกลับให้ผู้สร้าง)' : 'Attach a supporting file for the rejection'}</p>
                )}
                <input ref={fileRef} type="file" onChange={onPick} disabled={uploading} className="text-[12px]" />
                {uploading && <p className="text-gray-400 text-xs mt-1">{t('view.uploading')}</p>}
                <p className="text-gray-400 text-[11px] mt-1">{t('view.maxPerFile')}</p>
              </div>
            )}
          </div>

          <div className="card p-5 h-fit">
            <div className="font-bold text-ocean-dark text-sm mb-3">{t('view.approvalPath')}</div>
            {steps.map((s, i) => (
              <div key={i} className="relative pl-4 pb-3.5 border-l-2 last:border-l-transparent border-gray-200">
                <span className="absolute -left-[7px] top-0.5 w-3 h-3 rounded-full border-2 border-white" style={{ background: s.c }} />
                <div className="text-[13px] font-semibold">{s.t}</div>
                <div className="text-gray-400 text-[11.5px]">{s.w}{s.d ? ' · ' + fmtDate(s.d, lang) : ' · ' + t('view.pendingAction')}</div>
                {s.cm && <div className="bg-ocean-light text-ocean-dark px-2.5 py-1.5 rounded-md mt-1.5 text-[12px]">💬 {s.cm}</div>}
              </div>
            ))}
          </div>
        </div>
      </div>

      {modal && (
        <div className="fixed inset-0 bg-ink/50 grid place-items-center p-5 z-50" onClick={() => setModal(null)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold">{modal === 'approve' ? t('view.confirmApprove') : modal === 'hold' ? t('view.confirmHold') : t('view.confirmReject')}</h3>
            <p className="text-gray-500 text-[13px] mt-1">{modal === 'reject' ? t('view.provideReason') : t('view.addComment')}</p>
            <textarea className="input min-h-[90px] mt-2.5" value={comment} onChange={(e) => setComment(e.target.value)} />
            <div className="flex gap-2.5 justify-end mt-4">
              <button className="btn btn-ghost" onClick={() => setModal(null)}>{t('common.cancel')}</button>
              <button className={'btn ' + (modal === 'approve' ? 'btn-green' : modal === 'hold' ? 'bg-amber-400 text-amber-950 hover:bg-amber-500' : 'btn-red')} onClick={act}>{modal === 'approve' ? t('view.approveBtn') : modal === 'hold' ? t('view.holdBtn') : t('view.rejectBtn')}</button>
            </div>
          </div>
        </div>
      )}

      {fwd && (
        <div className="fixed inset-0 bg-ink/50 grid place-items-center p-5 z-50" onClick={() => setFwd(false)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold">{t('view.forwardTitle')}</h3>
            <p className="text-gray-500 text-[13px] mt-1">{t('view.forwardDesc')}</p>
            {memo.forwardedAt && (
              <p className="text-[12px] text-emerald-700 bg-emerald-50 rounded-lg px-3 py-2 mt-2">
                {lang === 'th'
                  ? 'เอกสารเลขเดิม — ระบบจะส่งต่อในอีเมลเดิม (thread เดียวกัน) ไม่ขึ้นอีเมลใหม่ เลือกปลายทางเดิมเพื่อส่งเวอร์ชันอัปเดต (เช่น หลังบันทึกยอดใช้จริง) ได้'
                  : 'Same memo — sent as a follow-up in the original email thread. Re-select a recipient to send the updated version (e.g. after settling actuals).'}
              </p>
            )}
            <div className="mt-3 space-y-2">
              {fwdOpts(memo.companyCode).map((o) => {
                const alreadySent = sentRecips.includes(o.email);
                return (
                  <label key={o.email} className="flex items-center gap-2.5 rounded-lg border border-slate-200 px-3 py-2.5 text-[13.5px] cursor-pointer hover:bg-slate-50">
                    <input type="checkbox" className="h-4 w-4 accent-emerald-600" checked={recips.includes(o.email)} onChange={() => toggleRecip(o.email)} />
                    <span className="flex-1">{o.label}</span>
                    {alreadySent && <span className="text-[11.5px] text-slate-400">{lang === 'th' ? 'ส่งแล้ว · ส่งซ้ำได้' : 'sent · resend ok'}</span>}
                  </label>
                );
              })}
            </div>
            <div className="flex gap-2.5 justify-end mt-4">
              <button className="btn btn-ghost" onClick={() => setFwd(false)}>{t('common.cancel')}</button>
              <button className="btn btn-green" onClick={doForward} disabled={fwdBusy || !recips.length}>{fwdBusy ? t('view.forwardSending') : t('view.forwardSend')}</button>
            </div>
          </div>
        </div>
      )}

      {pick && (
        <div className="fixed inset-0 bg-ink/50 grid place-items-center p-5 z-50" onClick={() => setPick(false)}>
          <div className="bg-white rounded-2xl p-6 w-full max-w-md" onClick={(e) => e.stopPropagation()}>
            <h3 className="text-lg font-bold">{lang === 'th' ? 'เลือกผู้อนุมัติ' : 'Choose an approver'}</h3>
            <p className="text-gray-500 text-[13px] mt-1">
              {lang === 'th'
                ? 'ยังไม่ได้ตั้งผู้อนุมัติขั้นแรกให้คุณในระบบ กรุณาเลือกผู้ที่จะส่งบันทึกนี้ไปอนุมัติ'
                : 'You have no default first approver set. Choose who should approve this memo.'}
            </p>
            <select className="input mt-3" value={chosen} onChange={(e) => setChosen(e.target.value)}>
              {approverList.length === 0 && <option value="">—</option>}
              {approverList.map((a: any) => (
                <option key={a.id} value={a.id}>
                  {a.name} — {roleLabel(a.role)}{a.deptCode ? ' · ' + a.deptCode : ''}
                </option>
              ))}
            </select>
            <div className="flex gap-2.5 justify-end mt-4">
              <button className="btn btn-ghost" onClick={() => setPick(false)}>{t('common.cancel')}</button>
              <button className="btn btn-primary" onClick={() => submit(Number(chosen))} disabled={submitBusy || !chosen}>{t('view.submit')}</button>
            </div>
          </div>
        </div>
      )}

      {preview && (
        <div className="fixed inset-0 bg-ink/70 grid place-items-center p-5 z-50" onClick={closePreview}>
          <div className="bg-white rounded-2xl overflow-hidden w-full max-w-4xl max-h-[90vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-100">
              <div className="font-semibold text-[13px] truncate mr-2">📎 {preview.name}</div>
              <div className="flex items-center gap-3 shrink-0">
                <a className="text-ocean text-[13px] hover:underline" href={preview.url} download={preview.name}>{t('view.downloadPdf')}</a>
                <button className="text-gray-500 hover:text-ink text-lg leading-none" onClick={closePreview}>✕</button>
              </div>
            </div>
            <div className="bg-gray-50 flex-1 overflow-auto grid place-items-center">
              {preview.loading
                ? <div className="p-10 text-center text-slate-500 text-[14px]">{lang === 'th' ? 'กำลังแปลงไฟล์ .heic เพื่อแสดงตัวอย่าง…' : 'Converting .heic for preview…'}</div>
                : preview.heic
                  ? <div className="p-8 text-center">
                      <div className="text-[40px] mb-2">🖼️</div>
                      <div className="text-[14px] font-semibold text-ink mb-1">{preview.name}</div>
                      <p className="text-[13px] text-slate-500 mb-4">{lang === 'th' ? 'ไฟล์ .heic (รูปจาก iPhone) เบราว์เซอร์แสดงตัวอย่างไม่ได้' : 'Browsers can’t preview .heic files'}</p>
                      <a className="btn btn-primary" href={preview.url} download={preview.name}>{lang === 'th' ? 'ดาวน์โหลดเพื่อเปิดดู' : 'Download to view'}</a>
                    </div>
                  : preview.mime.startsWith('image/')
                    ? <img src={preview.url} alt={preview.name} className="max-w-full max-h-[80vh] object-contain" />
                    : <iframe src={preview.url} title={preview.name} className="w-full h-[80vh] border-0" />}
            </div>
          </div>
        </div>
      )}

      {pdfView && (
        <div className="fixed inset-0 bg-ink/70 grid place-items-center p-5 z-50" onClick={closePdfPreview}>
          <div className="bg-white rounded-2xl overflow-hidden w-full max-w-4xl max-h-[92vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between px-4 py-2.5 border-b border-gray-100">
              <div className="font-semibold text-[13px] truncate mr-2">📄 {lang === 'th' ? 'ตัวอย่าง PDF' : 'PDF preview'} · {memo.memoNo}</div>
              <div className="flex items-center gap-3 shrink-0">
                <button className="text-ocean text-[13px] hover:underline" onClick={() => api.openPdf(mid, memo.memoNo).catch((e) => alert(e.message))}>{t('view.downloadPdf')}</button>
                <button className="text-gray-500 hover:text-ink text-lg leading-none" onClick={closePdfPreview}>✕</button>
              </div>
            </div>
            <div className="bg-gray-50 flex-1 overflow-auto">
              <iframe src={pdfView} title="PDF" className="w-full h-[82vh] border-0" />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
