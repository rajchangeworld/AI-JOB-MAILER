import { useEffect, useState } from 'react';
import { api } from '../api/index.js';
import Icon from './Icon.jsx';
import { Spinner } from './Feedback.jsx';

const POLL_MS = 10_000;
const hhmm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });

const fmtDay = (iso) => new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });

/**
 * Two short lines above the list: AI drafts (off / daily limit / "3 ban rahe hain" / idle) and the email finder
 * (off / monthly limit / "2 dhoond raha" + Tavily credits). GET /jobs/ai-status on mount, whenever the number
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

function FinderLine({ finder, finding }) {
  const credits = `Tavily credits ${finder.creditsUsedThisMonth}/${finder.monthlyBudget} is mahine`;
  if (!finder.enabled) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="alert" size={14} /> Email finder OFF — <code>backend/.env</code> me TAVILY_API_KEY daalo
      </p>
    );
  }
  if (finder.pausedUntil) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="clock" size={14} /> Tavily ki is mahine ki free limit poori — {fmtDay(finder.pausedUntil)} se phir
        dhoondega · {credits}
      </p>
    );
  }
  if (finding > 0) {
    return (
      <p className="ai-line ai-line--busy" role="status">
        <Spinner /> Email finder: {finding} dhoond raha · {credits}
      </p>
    );
  }
  return (
    <p className="ai-line" role="status">
      <Icon name="search" size={14} /> Email finder on · aaj {finder.foundToday} mile, {finder.notFoundToday} nahi mile ·{' '}
      {credits}
    </p>
  );
}

function DraftLine({ status, drafting }) {
  if (!status.enabled) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="alert" size={14} /> AI off — <code>backend/.env</code> me GROQ_API_KEY daalo
      </p>
    );
  }
  if (status.pausedUntil) {
    return (
      <p className="ai-line ai-line--warn" role="status">
        <Icon name="clock" size={14} /> Aaj ki free limit poori — ~{hhmm(status.pausedUntil)} ke baad drafts apne aap
        banenge
      </p>
    );
  }
  if (drafting > 0) {
    return (
      <p className="ai-line ai-line--busy" role="status">
        <Spinner /> AI drafts: {drafting} ban {drafting === 1 ? 'raha hai' : 'rahe hain'}
      </p>
    );
  }
  return (
    <p className="ai-line" role="status">
      <Icon name="sparkles" size={14} /> AI drafts on · aaj {status.draftsToday} bane · email wali nayi companies ka
      draft apne aap banta hai
    </p>
  );
}
