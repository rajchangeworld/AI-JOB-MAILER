import { useEffect, useState } from 'react';
import { formatClock } from '../utils/timeAgo.js';

/**
 * Live "2:41" countdown to `target`.
 * `scale` speeds it up: the mock sends every 3s instead of every 3 min and reports
 * timeScale = 60, so the countdown still reads in real minutes (1 real second = 1 minute).
 */
export default function Countdown({ target, scale = 1, doneText = 'now' }) {
  const [now, setNow] = useState(() => Date.now());
  const s = scale > 0 ? scale : 1;

  useEffect(() => {
    if (!target) return undefined;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), Math.max(100, Math.min(1000, 1000 / s)));
    return () => clearInterval(t);
  }, [target, s]);

  if (!target) return null;
  const ms = (new Date(target).getTime() - now) * s;
  return <span className="countdown">{ms <= 500 ? doneText : formatClock(ms)}</span>;
}
