import { useEffect, useState } from 'react';
import { api } from '../api/index.js';
import Icon from './Icon.jsx';
import { Spinner } from './Feedback.jsx';

const POLL_MS = 10_000;
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const fmtDay = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/**
 * Two short lines above the list: AI drafts (off / daily limit / "3 in progress" / idle) and the email finder
 * (off / monthly limit / "2 searching" + Tavily credits). GET /jobs/ai-status on mount, whenever the number
 * of drafting / finding rows changes, and every 10s while anything is running.
 */
export default function AiStatusLine({ jobs }) {
  const drafting = jobs.filter((j) => j.status === 'drafting').length;
  const finding = jobs.filter((j) => j.status === 'finding').length;
  const [status, setStatus] = useState(null);

  useEffect(() => {
    let live = true;
    let timer;
    const load = async () => {
      try {
        const s = await api.getAiStatus();
        if (live) setStatus(s);
      } catch {
        /* the list request already shows connection problems */
      }
      if (live && drafting + finding > 0) timer = setTimeout(load, POLL_MS);
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [drafting, finding]);

  if (!status) return null;
  return (
    <div className="ai-lines">
      <DraftLine status={status} drafting={drafting} />
      {status.finder && <FinderLine finder={status.finder} finding={finding} />}
    </div>
  );
}

// Same number as the backend (findWorker LOW_MONTHLY_CREDITS): below it, "not found" rows are not searched again
// automatically — only with the "Find again" button.
const LOW_MONTHLY_CREDITS = 50;

function FinderLine({ finder, finding }) {
  const low = finder.monthlyBudget - finder.creditsUsedThisMonth < LOW_MONTHLY_CREDITS;
  const credits = `Tavily credits ${finder.creditsUsedThisMonth}/${finder.monthlyBudget} this month${
    low ? ' · automatic re-searches off (under 50 left) — use Find again' : ''
  }`;
  if (!finder.enabled) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="alert" size={14} /> Email finder OFF — set TAVILY_API_KEY in <code>backend/.env</code>
      </p>
    );
  }
  if (finder.pausedUntil) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="clock" size={14} /> Tavily monthly free limit used up — searching again from {fmtDay(finder.pausedUntil)} ·
        {credits}
      </p>
    );
  }
  if (finding > 0) {
    return (
      <p className="ai-line ai-line--busy" role="status">
        <Spinner /> Email finder: searching {finding} · {credits}
      </p>
    );
  }
  return (
    <p className="ai-line" role="status">
      <Icon name="search" size={14} /> Email finder on · today {finder.foundToday} found, {finder.notFoundToday} not found ·{' '}
      {credits}
    </p>
  );
}

function DraftLine({ status, drafting }) {
  if (!status.enabled) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="alert" size={14} /> AI off — set GROQ_API_KEY in <code>backend/.env</code>
      </p>
    );
  }
  if (status.pausedUntil) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="clock" size={14} /> Daily free limit used up — drafts resume on their own after
        ~{hhmm(status.pausedUntil)}
      </p>
    );
  }
  if (drafting > 0) {
    return (
      <p className="ai-line ai-line--busy" role="status">
        <Spinner /> AI drafts: writing {drafting}
      </p>
    );
  }
  return (
    <p className="ai-line" role="status">
      <Icon name="sparkles" size={14} /> AI drafts on · today {status.draftsToday} written · new companies with an email get a
      draft automatically
    </p>
  );
}
