import { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { supabase } from '../../lib/supabase';

// Website traffic from SEA's Google Analytics (Peter, 11 Dec 2026). The numbers come
// from the website-analytics edge function; nothing is stored in the CRM.

const RANGES = [7, 28, 90];
const fmt = (n) => (n >= 10000 ? `${(n / 1000).toFixed(1)}k` : Math.round(n).toLocaleString('en-US'));
const mins = (s) => `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
const SOURCE_NAMES = { 'Organic Search': 'Google search', 'Paid Search': 'Google Ads', 'Direct': 'Typed in or bookmarked', 'Referral': 'Other websites', 'Organic Social': 'Social media', 'Paid Social': 'Paid social', 'Cross-network': 'Google Ads (all networks)', 'Unassigned': 'Unknown' };

function Change({ now, before }) {
  if (!before) return null;
  const pct = Math.round(((now - before) / before) * 100);
  if (!isFinite(pct)) return null;
  return <span className={`text-[13px] font-semibold ${pct >= 0 ? 'text-emerald-500' : 'text-red-500'}`}>{pct >= 0 ? '+' : ''}{pct}%</span>;
}

function Chart({ daily }) {
  if (!daily.length) return null;
  const W = 1000, H = 160, max = Math.max(1, ...daily.map((d) => d.users));
  const x = (i) => (daily.length === 1 ? W / 2 : (i / (daily.length - 1)) * W);
  const y = (v) => H - 8 - (v / max) * (H - 24);
  const line = daily.map((d, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(d.users).toFixed(1)}`).join(' ');
  const label = (s) => new Date(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T12:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full h-40" preserveAspectRatio="none" aria-label="Visitors per day">
        <path d={`${line} L${W},${H} L0,${H} Z`} fill="currentColor" className="text-ember/10" />
        <path d={line} fill="none" stroke="currentColor" strokeWidth="2.5" className="text-ember" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="flex justify-between text-[13px] text-muted mt-1">
        <span>{label(daily[0].date)}</span><span>Most in a day: {fmt(max)}</span><span>{label(daily[daily.length - 1].date)}</span>
      </div>
    </div>
  );
}

function List({ title, rows, unit, rename }) {
  return (
    <div className="glass-card rounded-2xl p-5">
      <div className="text-[17px] font-bold text-paper mb-3">{title}</div>
      {!rows.length ? <div className="text-[15px] text-muted">No data yet</div> : (
        <div className="space-y-2">
          <div className="flex text-[13px] text-muted"><span className="flex-1" /><span className="w-20 text-right">{unit}</span><span className="w-24 text-right">Enquiries</span></div>
          {rows.map((r) => (
            <div key={r.name} className="flex items-center text-[15px]">
              <span className="flex-1 min-w-0 truncate text-paper" title={r.name}>{rename ? rename(r.name) : r.name}</span>
              <span className="w-20 text-right font-semibold text-paper">{fmt(r.value)}</span>
              <span className="w-24 text-right text-muted">{r.enquiries ? fmt(r.enquiries) : ''}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default function WebsiteTraffic() {
  const [days, setDays] = useState(28);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);

  const load = async (d = days) => {
    setLoading(true); setError('');
    const { data: r, error: e } = await supabase.functions.invoke('website-analytics', { body: { days: d } });
    if (e || r?.error) setError(r?.error || e.message || 'Could not load traffic');
    else setData(r);
    setLoading(false);
  };
  useEffect(() => { load(days); }, [days]); // eslint-disable-line react-hooks/exhaustive-deps

  const t = data?.totals, p = data?.previous;
  const tiles = t ? [
    { label: 'Visitors', v: fmt(t.activeUsers), now: t.activeUsers, was: p?.activeUsers },
    { label: 'Visits', v: fmt(t.sessions), now: t.sessions, was: p?.sessions },
    { label: 'Page views', v: fmt(t.screenPageViews), now: t.screenPageViews, was: p?.screenPageViews },
    { label: 'Enquiries', v: fmt(t.keyEvents), now: t.keyEvents, was: p?.keyEvents },
    { label: 'Time on site', v: mins(t.averageSessionDuration), now: t.averageSessionDuration, was: p?.averageSessionDuration },
  ] : [];

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3 flex-wrap">
        <div className="flex-1 min-w-0">
          <div className="text-[20px] font-bold text-paper">Website traffic</div>
          <div className="text-[15px] text-muted">From Google Analytics. Change is against the {days} days before.</div>
        </div>
        <div className="flex gap-1">
          {RANGES.map((r) => (
            <button key={r} onClick={() => setDays(r)}
              className={`h-12 px-4 rounded-xl text-[15px] font-semibold border ${days === r ? 'border-ember bg-ember/10 text-paper' : 'border-bdr text-muted hover:text-paper'}`}>
              {r} days
            </button>
          ))}
          <button onClick={() => load()} aria-label="Reload" className="h-12 w-12 rounded-xl border border-bdr text-muted hover:text-paper flex items-center justify-center">
            <RefreshCw size={18} className={loading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {error && <div className="glass-card rounded-2xl p-5 text-[15px] text-red-500">{error}</div>}

      {data && data.configured === false && (
        <div className="glass-card rounded-2xl p-5 border-l-2 border-amber-400">
          <div className="text-[17px] font-bold text-paper mb-1">Not connected to Google Analytics yet</div>
          <div className="text-[15px] text-muted">Once the Google Analytics login is added to this CRM, the website's visitors, top pages and where they came from show here.</div>
        </div>
      )}

      {data?.configured && (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {tiles.map((x) => (
              <div key={x.label} className="glass-card rounded-2xl p-4">
                <div className="text-[13px] text-muted">{x.label}</div>
                <div className="text-[26px] font-bold text-paper leading-tight">{x.v}</div>
                <Change now={x.now} before={x.was} />
              </div>
            ))}
          </div>
          <div className="glass-card rounded-2xl p-5">
            <div className="text-[17px] font-bold text-paper mb-2">Visitors per day</div>
            <Chart daily={data.daily} />
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <List title="Top pages" rows={data.pages} unit="Views" />
            <List title="Where visitors came from" rows={data.sources} unit="Visits" rename={(n) => SOURCE_NAMES[n] || n} />
            <List title="Towns and cities" rows={data.cities} unit="Visitors" rename={(n) => (n === '(not set)' ? 'Unknown' : n)} />
            <List title="Devices" rows={data.devices} unit="Visitors" rename={(n) => n.charAt(0).toUpperCase() + n.slice(1)} />
          </div>
        </>
      )}
    </div>
  );
}
