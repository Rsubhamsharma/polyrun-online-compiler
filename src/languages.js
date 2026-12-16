// Language map for the JDoodle Compiler API.
//
// Every value here was read from JDoodle's own docs on 2026-12-16:
//   https://www.jdoodle.com/docs/api/languages   (language codes and version lists)
//   https://www.jdoodle.com/docs/api/rest        (request fields; versionIndex is a STRING
//                                                 and is a position in the list, not a version number)
//
// versionIndex is deliberately pinned. "0" means the oldest version JDoodle still keeps,
// not "latest", so each pin below names the version it selects.
export const LANGUAGES = {
  c: {
    label: 'C',
    language: 'c',
    // C: GCC 5.3.0 (0), Zapcc 5.0.0 (1), GCC 7.2.0 (2), GCC 8.1.0 (3), GCC 9.1.0 (4),
    //    GCC 11.1.0 (5), GCC 13.2.1 (6), GCC 15.2.1 (7)
    versionIndex: '7',
    version: 'GCC 15.2.1',
  },
  cpp: {
    label: 'C++',
    language: 'cpp',
    // C++: same list as C, GCC 15.2.1 is index 7. Default dialect is C++17 or newer.
    versionIndex: '7',
    version: 'GCC 15.2.1',
  },
  java: {
    label: 'Java',
    language: 'java',
    // Java: JDK 1.8.0_66 (0), 9.0.1 (1), 10.0.1 (2), 11.0.4 (3), 17.0.1 (4), 21.0.0 (5), 26.0.2 (6)
    // Pinned to JDK 21 LTS (index 5) rather than the newest 26.
    versionIndex: '5',
    version: 'JDK 21.0.0',
  },
  python: {
    label: 'Python',
    language: 'python3',
    // python3: 3.5.1 (0), 3.6.3 (1), 3.6.5 (2), 3.7.4 (3), 3.9.9 (4), 3.11.5 (5), 3.14.3 (6)
    // Pinned to 3.11.5 (index 5), the version most teaching material targets.
    versionIndex: '5',
    version: 'Python 3.11.5',
  },
  csharp: {
    label: 'C#',
    language: 'csharp',
    // C#: mono 4.2.2 (0), mono 5.0.0 (1), mono 5.10.1 (2), mono 6.0.0 (3), mono-6.12.0 (4),
    //     dotnet: 7.0.13 (5), .NET 10.0 (6)
    versionIndex: '6',
    version: '.NET 10.0',
  },
};

export function languageFor(id) {
  if (typeof id !== 'string') return null;
  return Object.prototype.hasOwnProperty.call(LANGUAGES, id) ? LANGUAGES[id] : null;
}

export function publicLanguages() {
  return Object.entries(LANGUAGES).map(([id, v]) => ({ id, label: v.label, version: v.version }));
}
