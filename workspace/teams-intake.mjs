// Deterministic, local triage. No model turn, sender-name trust, or new permissions.
// This is an allowlist for common English/German request forms, not intent inference.
const ticketPattern = /(?<![\p{L}\p{N}_-])[A-Z][A-Z0-9]{1,14}-[1-9][0-9]{0,11}(?![\p{L}\p{N}_-])/gu;
export const teamsTickets = text => new Set(text.match(ticketPattern) ?? []);
export const teamsText = text => text.normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase();
const greeting = /^(?:hi|hallo|hey|hello|moin|guten morgen|good morning)(?:\s+[^,!?\n]{1,48})?[,!]\s*/iu;
const action = 'check|verify|investigate|review|analyse|analyze|fix|debug|test|implement|compare|explain|summarize|prepare|update|find|look (?:at|into)|help (?:me|us) with|tell (?:me|us)|give (?:me|us)|show (?:me|us)|prüf(?:e|en)?|überprüf(?:e|en)?|schau(?:e|en)?|untersuch(?:e|en)?|analysier(?:e|en)?|beheb(?:e|en)?|test(?:e|en)?|implementier(?:e|en)?|vergleich(?:e|en)?|erklär(?:e|en)?|fass(?:e|en)?|erstell(?:e|en)?|find(?:e|en)?|hilf|sag(?:e|en)?|zeig(?:e|en)?';
const imperative = new RegExp(`^(?:(?:please|bitte|könntest du bitte|could you please)\\s+)?(?:${action})\\s+\\S`, 'u');
const request = /^(?:(?:can|could|would|will) you|(?:kannst|könntest|können|könnten|würdest|würden|magst) (?:du|sie)|du (?:musst|solltest) bitte|(?:i|we) need (?:help|you)|ich (?:brauche|benötige) (?:hilfe|deine hilfe))\s+\S/u;
const germanRequest = /^(?:bitte\s+\S.*\s+(?:prüfen|nachsehen|anschauen|beheben|untersuchen|vergleichen|erklären|testen|analysieren|zusammenfassen))\s*[.!?]*$/u;
const question = /^(?:what|which|why|how|where|when|who|is|are|has|have|did|does|do|was|welch\p{L}*|warum|wieso|wie|wo|wann|wer|ist|sind|hat|haben|gibt)\s+[^?]+\?/u;
const social = /^(?:(?:how are you(?: doing)?|how(?:'s| is) it going|wie geht(?:'s| es) dir|wie geht's|alles gut|how was your weekend|wann gehen wir (?:essen|in die mittagspause)|when are we going (?:to lunch|for lunch)|(?:(?:wollen|gehen) wir|kommst du) (?:mit |heute )?(?:essen|zum mittagessen)|(?:can|could|would) you (?:join us|come) for lunch)\s*[?!.]*|(?:thanks|thank you|danke|vielen dank|ok(?:ay)?|alles klar|got it|sounds good|verstanden|passt|erledigt|done)[!.\s]*)$/u;
const statusPrefix = /^(?:(?:status )?update (?:on|for|from|zu)|follow[ -]?up (?:on|for)|nachtrag zu|rückmeldung zu|stand zu)\b/u;
const issueUpdate = /\b(?:still fails|still broken|new error|now reproducible|reproduced|regression|weiterhin (?:kaputt|offen|ein fehler)|neuer fehler|jetzt reproduzierbar|reproduziert|schlägt weiterhin fehl)\b/u;

export function teamsIntakeText(text) {
  // Inspect the visible text outside Markdown quote/code blocks; deliver the
  // original literal unchanged if the message is admitted.
  let fence;
  return text.split(/\r?\n/u).filter(line => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker && !fence) { fence = marker; return false; }
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length && /^\s*(?:`+|~+)\s*$/u.test(line)) fence = undefined;
      return false;
    }
    return !/^\s*>/u.test(line);
  }).join('\n').trim().replace(greeting, '').replace(/^(?:@[^,!:;\n]{1,60}[,:!]|@[\p{L}\p{N}_.-]+)\s+/u, '');
}

// Check individual clauses as well as the first line. Keep routing and
// permissions separate: a match only warrants a private review.
const incident = /\b(?:outage|sev[ -]?[01]|production incident|störung|ausfall|produktionsausfall|datenverlust|sicherheitsvorfall|security incident|data loss|release blocker)\b|\b(?:prod(?:uction)?|produktion|deployment|pipeline|database|datenbank|vpn|api|service|login|gateway|backup|server|cluster|build)\b.{0,64}\b(?:down|offline|unavailable|blocked|broken|failing|failed|ausgefallen|blockiert|fehlgeschlagen|nicht erreichbar|funktioniert nicht|schlägt fehl)\b/iu;
const resolved = /\b(?:resolved|fixed|restored|behoben|gelöst|entwarnung|wieder erreichbar|kein(?:e|en)? (?:störung|ausfall|produktionsausfall|datenverlust|sicherheitsvorfall)|no (?:(?:more|active|known|current) )?(?:outage|incident|data loss))\b/u;
const urgent = /\b(?:urgent|asap|dringend|heute noch|bis heute|bis morgen|by tomorrow|by noon|due today)\b.{0,90}\b(?:need|please|bitte|brauchen|benötigen|freigabe|approval|prüfen|erledigen)\b/u;
const addressed = /^(?:[\p{L}.'-]+(?:,?\s+[\p{L}.'-]+){0,4})[,!:]\s+/u;
const appeal = /^(?:can|could|would) (?:anyone|somebody|someone)|^(?:kann|könnte) (?:jemand|wer)|^(?:wir brauchen|wir benötigen|we need)\s+(?:hilfe|support|freigabe|approval|assistance|zugriff|access)\b/u;
function relevantClause(line, index, clauses) {
  // teamsText normalizes case before all incident, resolution and request checks.
  const value = teamsText(line).replace(/^\d{1,3}[.)]\s+/, '');
  if (!value || /^[/>]/u.test(value) || social.test(value)) return false;
  if (statusPrefix.test(value) && !incident.test(value)) return false;
  const next = teamsText(clauses[index + 1] ?? '');
  const cleared = text => resolved.test(text) && !/\b(?:not|nicht|never) (?:yet |mehr )?(?:fixed|resolved|restored|behoben|gelöst|wieder erreichbar)\b/u.test(text);
  if (urgent.test(value) || (incident.test(value) && !cleared(value) && !cleared(next))) return true;
  const body = value.replace(addressed, '');
  return !social.test(body) && (appeal.test(body) || imperative.test(body) || request.test(body) || germanRequest.test(body) || question.test(body));
}

export function actionableTeamsText(content, { relatedTicket = false } = {}) {
  const value = teamsText(content);
  if (!value || /^[/>]/u.test(value) || social.test(value)) return false;
  if (content.split(/\r?\n|(?<=[.!?])\s+/u).some(relevantClause)) return true;
  if (statusPrefix.test(value)) {
    // A heading or ticket ID by itself does not contain a useful update.
    const detail = teamsText(content.replace(ticketPattern, '')).replace(statusPrefix, '').replace(/^[\s:;,.–—-]+/u, '');
    return relatedTicket && /\p{L}/u.test(detail) && !social.test(detail);
  }
  return imperative.test(value) || request.test(value) || germanRequest.test(value) || question.test(value) || (relatedTicket && issueUpdate.test(value));
}
