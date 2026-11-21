// Small presentational pieces: spinner, skeletons, pills, tags.
import Icon from './Icon.jsx';
import { CATEGORIES, CONFIDENCE } from '../utils/constants.js';
import { prettyUrl } from '../utils/format.js';

export function Spinner({ size, className = '' }) {
  return <span className={`spinner ${size === 'lg' ? 'spinner--lg' : ''} ${className}`} aria-hidden="true" />;
}

export function Skeleton({ width = '100%', height = 14, radius, style }) {
  return <span className="skeleton" style={{ width, height, borderRadius: radius, ...style }} aria-hidden="true" />;
}

export function SkeletonRows({ rows = 5, height = 44 }) {
  return (
    <div className="skeleton-stack" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} height={height} radius={10} style={{ opacity: 1 - i * 0.12 }} />
      ))}
    </div>
  );
}

export function CategoryPill({ category }) {
  const c = CATEGORIES[category] || CATEGORIES.unclassified;
  return <span className={`pill tone-${c.tone}`}>{c.label}</span>;
}

/** "AI" tag + confidence tag with the source URL in a tooltip */
export function AiEmailTags({ job, showSource = false }) {
  if (!job.emailConfidence) return null;
  const c = CONFIDENCE[job.emailConfidence] || CONFIDENCE.medium;
  const source = job.emailSource && job.emailSource !== 'user' ? job.emailSource : '';
  return (
    <>
      <span className="tag tag--ai" data-tip={source ? `Found at: ${prettyUrl(source)}` : 'Found by AI'}>
        AI
      </span>
      <span className={`tag tone-${c.tone}`} data-tip={source ? `Found at: ${prettyUrl(source)}` : undefined}>
        {c.label}
      </span>
      {showSource && source && (
        <a href={source} target="_blank" rel="noreferrer" className="row text-sm" style={{ gap: 4 }}>
          {prettyUrl(source)} <Icon name="external" size={12} />
        </a>
      )}
    </>
  );
}
