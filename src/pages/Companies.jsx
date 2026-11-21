import { useEffect, useMemo, useState } from 'react';
import { api } from '../api/index.js';
import { useApp } from '../context/AppContext.jsx';
import { useAuth } from '../auth/useAuth.js';
import { keys, readLocal, writeLocal } from '../utils/storage.js';
import AddCompanyForm from '../components/AddCompanyForm.jsx';
import BulkAdd from '../components/BulkAdd.jsx';
import CompanyList from '../components/CompanyList.jsx';
import SendBar from '../components/SendBar.jsx';

const STAT_CARDS = [
  { key: 'total', label: 'Total', filter: 'all' },
  { key: 'pending', label: 'Pending', filter: 'pending', color: 'var(--muted)' },
  { key: 'drafted', label: 'Draft ready', filter: 'drafted', color: 'var(--accent)' },
  { key: 'queued', label: 'Queued', filter: 'queued', color: 'var(--info)' },
  { key: 'not_found', label: 'Email nahi mila', filter: 'not_found', color: 'var(--warning)' },
  { key: 'sentLive', label: 'Sent', filter: 'sent', color: 'var(--success)' }, // real sends only
];

const TABS = [
  { key: 'single', label: 'Ek company' },
  { key: 'bulk', label: 'Bulk add' },
];

export default function Companies() {
  const { jobs, jobsLoaded, refreshJobs } = useApp();
  const { user } = useAuth();
  const tabKey = keys.companiesTab(user.id);
  const [tab, setTab] = useState(() => (readLocal(tabKey) === 'bulk' ? 'bulk' : 'single'));
  const [filter, setFilter] = useState('all');
  const [stats, setStats] = useState(null);

  useEffect(() => writeLocal(tabKey, tab), [tab, tabKey]);

  // Stat cards come from GET /jobs/stats — refetched whenever the list's status counts change
  const countsSig = useMemo(() => {
    const c = {};
    for (const j of jobs) c[j.status] = (c[j.status] || 0) + 1;
    return JSON.stringify(c);
  }, [jobs]);
  useEffect(() => {
    if (!jobsLoaded) return undefined;
    let live = true;
    api
      .jobStats()
      .then((s) => live && setStats(s))
      .catch(() => {}); // the list request shows the connection banner
    return () => {
      live = false;
    };
  }, [jobsLoaded, countsSig]);

  return (
    <div>
      <SendBar />
      <div className="stat-cards stat-cards--6">
        {STAT_CARDS.map((card) => (
          <button
            key={card.key}
            type="button"
            className={`stat-card ${filter === card.filter && card.filter !== 'all' ? 'is-active' : ''}`}
            aria-pressed={filter === card.filter}
            title={`List me ${card.label.toLowerCase()} dikhao`}
            onClick={() => setFilter(filter === card.filter ? 'all' : card.filter)}
          >
            <span className="stat-card__label">
              {card.color && <span className="stat-card__swatch" style={{ background: card.color }} />}
              {card.label}
            </span>
            <span className="stat-card__value row" style={{ gap: 8 }}>
              {stats ? stats[card.key] : '—'}
              {card.key === 'sentLive' && stats?.sentTest > 0 && <span className="stat-card__sub">+{stats.sentTest} test</span>}
            </span>
          </button>
        ))}
      </div>

      <section className="card add-card" aria-labelledby="add-title">
        <div className="add-card__head">
          <div>
            <h2 className="card__title" id="add-title">
              Companies add karo
            </h2>
            <p className="card__desc">Nayi companies list ke neeche judti hain. Role har company ke liye zaroori hai.</p>
          </div>
          <div className="seg" role="tablist" aria-label="Add mode">
            {TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                id={`tab-${t.key}`}
                aria-selected={tab === t.key}
                aria-controls="add-panel"
                className={tab === t.key ? 'is-active' : ''}
                onClick={() => setTab(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>
        <div role="tabpanel" id="add-panel" aria-labelledby={`tab-${tab}`}>
          {tab === 'single' ? (
            <AddCompanyForm onAdded={refreshJobs} />
          ) : (
            <BulkAdd jobs={jobs} onAdded={refreshJobs} />
          )}
        </div>
      </section>

      <CompanyList filter={filter} onFilter={setFilter} />
    </div>
  );
}
