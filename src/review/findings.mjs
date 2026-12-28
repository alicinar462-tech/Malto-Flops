const SEVERITIES = new Set(['critical', 'high', 'medium', 'low']);
const CATEGORIES = new Set(['bug', 'logic', 'security', 'error-handling', 'runtime', 'performance', 'input-validation', 'breaking-change']);
const FIELDS = ['severity', 'category', 'file', 'line', 'title', 'description', 'evidence', 'recommendation', 'confidence'];
const severityRank = { critical: 4, high: 3, medium: 2, low: 1 };

export function getAddedLines(patch) {
  const lines = [];
  let newLine = null;
  for (const line of patch.split(/\r?\n/)) {
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { newLine = Number(hunk[1]); continue; }
    if (newLine === null || line.startsWith('\\')) continue;
    if (line.startsWith('+') && !line.startsWith('+++ ')) {
      lines.push({ line: newLine, text: line.slice(1) });
      newLine++;
    } else if (line.startsWith('-') && !line.startsWith('--- ')) {
      // Removed lines do not advance the new-file line number.
    } else if (line.startsWith(' ')) newLine++;
  }
  return lines;
}

export function validateFindings(rawFindings, files) {
  if (!Array.isArray(rawFindings)) throw new TypeError('Review response findings must be an array.');
  if (rawFindings.length > 100) throw new TypeError('Review response contains too many findings.');
  if (!Array.isArray(files)) throw new TypeError('Review context must be an array of files.');
  const changedLinesByFile = new Map(files.map(file => [file.path, getAddedLines(file.patch)]));
  const validated = rawFindings.map((finding, index) => {
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) throw new TypeError(`Finding ${index + 1} must be an object.`);
    const keys = Object.keys(finding).sort();
    if (keys.length !== FIELDS.length || FIELDS.some(field => !Object.hasOwn(finding, field))) throw new TypeError(`Finding ${index + 1} has missing or unsupported fields.`);
    if (!SEVERITIES.has(finding.severity)) throw new TypeError(`Finding ${index + 1} has an unsupported severity.`);
    if (!CATEGORIES.has(finding.category)) throw new TypeError(`Finding ${index + 1} has an unsupported category.`);
    if (typeof finding.file !== 'string' || !changedLinesByFile.has(finding.file)) throw new TypeError(`Finding ${index + 1} references a file outside the supplied diff.`);
    if (!Number.isSafeInteger(finding.line) || finding.line < 1) throw new TypeError(`Finding ${index + 1} has an invalid line number.`);
    for (const field of ['title', 'description', 'evidence', 'recommendation']) {
      if (typeof finding[field] !== 'string' || finding[field].trim().length === 0 || finding[field].length > (field === 'description' ? 3000 : 1000)) throw new TypeError(`Finding ${index + 1} has an invalid ${field}.`);
    }
    if (typeof finding.confidence !== 'number' || !Number.isFinite(finding.confidence) || finding.confidence < 0 || finding.confidence > 1) throw new TypeError(`Finding ${index + 1} has an invalid confidence.`);
    const changedLine = changedLinesByFile.get(finding.file).find(item => item.line === finding.line);
    if (!changedLine || !changedLine.text.includes(finding.evidence)) throw new TypeError(`Finding ${index + 1} evidence must match an added line in the supplied diff.`);
    return Object.freeze({
      severity: finding.severity,
      category: finding.category,
      file: finding.file,
      line: finding.line,
      title: finding.title.trim(),
      description: finding.description.trim(),
      evidence: finding.evidence,
      recommendation: finding.recommendation.trim(),
      confidence: finding.confidence
    });
  });
  return deduplicateFindings(validated);
}

export function deduplicateFindings(findings) {
  const unique = new Map();
  for (const finding of findings) {
    const key = [finding.file.toLowerCase(), finding.line, finding.category, finding.title.trim().toLowerCase().replace(/\s+/g, ' ')].join('\0');
    const previous = unique.get(key);
    if (!previous || severityRank[finding.severity] > severityRank[previous.severity] || (finding.severity === previous.severity && finding.confidence > previous.confidence)) unique.set(key, finding);
  }
  return [...unique.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || severityRank[b.severity] - severityRank[a.severity]);
}
