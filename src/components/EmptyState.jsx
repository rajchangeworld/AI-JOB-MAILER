import Icon from './Icon.jsx';

/** Friendly placeholder for empty lists / no results */
export default function EmptyState({ icon = 'inbox', title, children, action, compact }) {
  return (
    <div className={`empty ${compact ? 'empty--compact' : ''}`}>
      <div className="empty__icon">
        <Icon name={icon} size={24} />
      </div>
      {title && <div className="empty__title">{title}</div>}
      {children && <div className="empty__text">{children}</div>}
      {action && <div className="empty__action">{action}</div>}
    </div>
  );
}
