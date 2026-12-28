import { getAddedLines } from '../findings.mjs';

function candidate({ file, line, text, severity, category, title, description, recommendation, confidence }) {
  return { severity, category, file, line, title, description, evidence: text.trim(), recommendation, confidence };
}

export function createLocalProvider() {
  return Object.freeze({
    name: 'local',
    async review({ files }) {
      if (!Array.isArray(files)) throw new TypeError('Local provider requires prepared files.');
      const findings = [];
      for (const file of files) {
        for (const changed of getAddedLines(file.patch)) {
          const text = changed.text;
          if (!text.trim()) continue;
          if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(text)) findings.push(candidate({
            file: file.path, line: changed.line, text, severity: 'high', category: 'security', title: 'Dynamic code execution in changed input path',
            description: 'This line evaluates a string as code. If the value can contain external or attacker-controlled data, it can execute arbitrary code in the application process.',
            recommendation: 'Remove dynamic evaluation. Replace it with an explicit parser or allowlisted operation, and validate any external input before use.', confidence: 0.78
          }));
          if (/\b(?:query|execute|raw|run)\s*\([^\n]*(?:\+\s*[A-Za-z_$]|\$\{)/i.test(text) && /\b(?:select|insert|update|delete|where|from)\b/i.test(text)) findings.push(candidate({
            file: file.path, line: changed.line, text, severity: 'high', category: 'security', title: 'Potential SQL injection in query construction',
            description: 'SQL text and a value appear to be combined on this line. If the value is not a fixed trusted constant, an attacker may change the query meaning.',
            recommendation: 'Use the database driver’s parameterized query API and pass values separately from SQL text.', confidence: 0.72
          }));
          if (/\b(?:exec|execSync)\s*\([^\n]*(?:\+\s*[A-Za-z_$]|`[^`]*\$\{)/.test(text)) findings.push(candidate({
            file: file.path, line: changed.line, text, severity: 'high', category: 'security', title: 'Potential command injection in shell command',
            description: 'A shell command is assembled with a variable or template expression. If that value is externally controlled, shell metacharacters can alter the executed command.',
            recommendation: 'Avoid shell command strings. Use execFile or spawn with a fixed executable and separate argument array, and validate arguments.', confidence: 0.76
          }));
          if (/\.innerHTML\s*=\s*(?!['"`])/.test(text)) findings.push(candidate({
            file: file.path, line: changed.line, text, severity: 'medium', category: 'security', title: 'Potential cross-site scripting through innerHTML',
            description: 'This assigns a non-literal expression to innerHTML. If it contains untrusted content, the browser may parse and execute injected markup or script.',
            recommendation: 'Use textContent for plain text. If HTML is required, sanitize it with a maintained allowlist sanitizer before insertion.', confidence: 0.7
          }));
          if (/\bcatch\s*\([^)]*\)\s*\{\s*\}/.test(text) || /^\s*catch\s*\{\s*\}/.test(text)) findings.push(candidate({
            file: file.path, line: changed.line, text, severity: 'medium', category: 'error-handling', title: 'Caught error is silently discarded',
            description: 'The catch block is empty, so a failure is hidden and the caller may continue as if the operation succeeded.',
            recommendation: 'Handle the expected failure explicitly, propagate it, or record a safe diagnostic and return a defined fallback.', confidence: 0.83
          }));
        }
      }
      return { findings };
    }
  });
}
