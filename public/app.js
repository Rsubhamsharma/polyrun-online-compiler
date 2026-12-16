const SAMPLES = {
  c: `#include <stdio.h>

int main(void) {
    char name[64];
    if (scanf("%63s", name) == 1) {
        printf("Hello, %s!\\n", name);
    } else {
        printf("Hello, C!\\n");
    }
    return 0;
}
`,
  cpp: `#include <iostream>
#include <string>

int main() {
    std::string name;
    if (std::cin >> name) {
        std::cout << "Hello, " << name << "!\\n";
    } else {
        std::cout << "Hello, C++!\\n";
    }
    return 0;
}
`,
  java: `import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner in = new Scanner(System.in);
        System.out.println(in.hasNext() ? "Hello, " + in.next() + "!" : "Hello, Java!");
    }
}
`,
  python: `name = input().strip() if not __import__("sys").stdin.isatty() else ""
print(f"Hello, {name or 'Python'}!")
`,
  csharp: `using System;

class Program {
    static void Main() {
        string name = Console.ReadLine();
        Console.WriteLine(string.IsNullOrEmpty(name) ? "Hello, C#!" : $"Hello, {name}!");
    }
}
`,
};

const el = (id) => document.getElementById(id);
const languageEl = el('language');
const versionEl = el('version');
const codeEl = el('code');
const stdinEl = el('stdin');
const runEl = el('run');
const outputEl = el('output');
const timingEl = el('timing');
const quotaEl = el('quota');

let languages = [];

function setOutput(text, kind) {
  outputEl.textContent = text;
  outputEl.className = 'output' + (kind ? ' ' + kind : '');
}

function currentLang() {
  return languages.find((l) => l.id === languageEl.value) || null;
}

let machineVersions = null;

function syncVersion() {
  const lang = currentLang();
  const real = machineVersions && machineVersions[languageEl.value];
  versionEl.textContent = real || (lang ? lang.version : '');
  codeEl.value = SAMPLES[languageEl.value] || '';
  stdinEl.value = languageEl.value === 'python' ? '' : 'Subham';
  if (languageEl.value === 'python') stdinEl.value = 'Subham';
}

async function loadHealth() {
  const res = await fetch('/api/health');
  const data = await res.json();
  languages = data.languages;
  if (machineVersions) { const real = machineVersions[languageEl.value]; if (real) versionEl.textContent = real; }
  languageEl.innerHTML = languages.map((l) => `<option value="${l.id}">${l.label}</option>`).join('');
  syncVersion();
}

// There is no gate: the page is open to anyone with the link, and the daily caps are the
// guard. Run is ready as soon as the languages have loaded.
function readyToRun() {
  runEl.disabled = false;
}

languageEl.addEventListener('change', syncVersion);

runEl.addEventListener('click', async () => {
  const lang = currentLang();
  if (!lang) return;
  runEl.disabled = true;
  setOutput('Running...', '');
  timingEl.textContent = '';
  const started = performance.now();
  try {
    const res = await fetch('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ language: lang.id, script: codeEl.value, stdin: stdinEl.value }),
    });
    const data = await res.json();
    if (!res.ok) {
      setOutput(data.message || 'The run was refused.', 'err');
      if (res.status === 429) quotaEl.textContent = data.error === 'ip_limit' ? 'your runs for today are used' : 'daily limit reached';
      return;
    }
    const notice = data.notice ? data.notice + '\n\n' : '';
    const text = notice + (data.errorText ? data.errorText : (data.output || '(the program printed nothing)'));
    setOutput(text, data.ok ? 'ok' : 'err');
    const bits = [`${Math.round(performance.now() - started)} ms round trip`];
    if (data.backEnd === 'jdoodle_fallback') bits.push('backup compiler');
    if (data.cpuTime) bits.push(`${data.cpuTime} s cpu`);
    if (data.memory) bits.push(`${Math.round(Number(data.memory) / 1024)} MB`);
    timingEl.textContent = bits.join(' | ');
    if (typeof data.used === 'number' && typeof data.limit === 'number') {
      quotaEl.textContent = `${data.used} of ${data.limit} runs used today`;
    }
  } catch (err) {
    setOutput('Could not reach the runner. Check the connection and try again.', 'err');
  } finally {
    runEl.disabled = false;
  }
});

// The page names where code runs, and that changes when the site runs programs on the
// machine instead of a third-party compiler.
async function loadBackEnd() {
  try {
    const res = await fetch('/api/config');
    if (!res.ok) return;
    const cfg = await res.json();
    if (cfg.backEnd !== 'machine') return;
    if (cfg.versions) {
      machineVersions = cfg.versions;
      const real = machineVersions[languageEl.value];
      if (real) versionEl.textContent = real;
    }
  } catch {}
}

await loadBackEnd();
await loadHealth();
readyToRun();
