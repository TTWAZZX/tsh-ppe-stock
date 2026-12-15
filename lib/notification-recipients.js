export const LINE_USER_ID_PATTERN = /^U[0-9a-f]{32}$/;
const ALLOWED_TOPICS = new Set(['all', 'issue', 'loan', 'stock', 'receipt', 'system']);

export function normalizeTopics(topics) {
  const normalized = [...new Set((Array.isArray(topics) ? topics : [])
    .map(topic => String(topic || '').trim().toLowerCase())
    .filter(topic => ALLOWED_TOPICS.has(topic)))];
  return normalized.length ? normalized : ['all'];
}

export async function readRecipientRows(supabase) {
  const { data, error } = await supabase
    .from('notification_recipients')
    .select('id,label,line_user_id,enabled,topics,created_at,updated_at')
    .order('created_at', { ascending: true });
  if (error) {
    console.error('[notification_recipients] read failed:', error.code);
    return { rows: [], available: false };
  }
  return { rows: data || [], available: true };
}

export function fallbackRecipient(rows, fallbackAdminUserId) {
  const fallback = String(fallbackAdminUserId || '').trim();
  return LINE_USER_ID_PATTERN.test(fallback) && !rows.some(row => row.line_user_id === fallback) ? fallback : null;
}

export function adminRecipientIds(rows, topic, fallbackAdminUserId) {
  const enabled = rows.filter(row => row.enabled !== false && LINE_USER_ID_PATTERN.test(String(row.line_user_id || '')));
  if (!enabled.length) {
    const fallback = fallbackRecipient(rows, fallbackAdminUserId);
    return fallback ? [fallback] : [];
  }
  const normalizedTopic = ALLOWED_TOPICS.has(topic) ? topic : 'all';
  return enabled.filter(row => {
    const topics = normalizeTopics(row.topics);
    return topics.includes('all') || topics.includes(normalizedTopic);
  }).map(row => row.line_user_id);
}
