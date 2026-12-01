/*
 * DuckyScript-Prüfung und Einfärbung für Flipper Zero "Bad USB".
 * Prüft jede Zeile und liefert farbige Abschnitte + Hinweise zurück.
 */
(function (root) {
  'use strict';

  const words = (s) => new Set(s.split(/\s+/).filter(Boolean));

  const STRING_CMDS = words('STRING STRINGLN ALTSTRING ALTCODE');
  const NUMBER_CMDS = words(
    'DELAY DEFAULT_DELAY DEFAULTDELAY STRING_DELAY STRINGDELAY DEFAULT_STRING_DELAY DEFAULTSTRINGDELAY REPEAT ALTCHAR'
  );
  const OTHER_CMDS = words(
    'ID SYSRQ HOLD RELEASE WAIT_FOR_BUTTON_PRESS MEDIA GLOBE MOUSEMOVE MOUSE_MOVE MOUSESCROLL MOUSE_SCROLL ' +
      'LEFTCLICK LEFT_CLICK RIGHTCLICK RIGHT_CLICK MIDDLECLICK MIDDLE_CLICK WHEELCLICK WHEEL_CLICK'
  );
  const MODIFIERS = words('CTRL CONTROL SHIFT ALT GUI WINDOWS CTRL-ALT CTRL-SHIFT ALT-SHIFT ALT-GUI GUI-SHIFT GUI-CTRL');
  const KEYS = words(
    'UP UPARROW DOWN DOWNARROW LEFT LEFTARROW RIGHT RIGHTARROW ENTER BREAK PAUSE CAPSLOCK DELETE BACKSPACE END ' +
      'ESC ESCAPE HOME INSERT NUMLOCK PAGEUP PAGEDOWN PRINTSCREEN SCROLLLOCK SPACE TAB MENU APP ' +
      Array.from({ length: 24 }, (_, i) => 'F' + (i + 1)).join(' ')
  );

  const isKnownWord = (w) =>
    STRING_CMDS.has(w) || NUMBER_CMDS.has(w) || OTHER_CMDS.has(w) || MODIFIERS.has(w) || KEYS.has(w) || w === 'REM';

  /**
   * Analysiert eine Zeile.
   * @returns {{segs: {t: string, c?: string}[], issues: {level: 'error'|'warn', msg: string}[]}}
   */
  function analyzeLine(line) {
    const segs = [];
    const issues = [];
    const m = /^(\s*)(\S*)(.*)$/.exec(line);
    const indent = m[1];
    const first = m[2];
    const rest = m[3];
    if (indent) segs.push({ t: indent });
    if (!first) {
      if (rest) segs.push({ t: rest });
      return { segs, issues };
    }

    const up = first.toUpperCase();
    const wrongCase = first !== up && isKnownWord(up);
    if (wrongCase) issues.push({ level: 'error', msg: `„${first}“ muss großgeschrieben werden: ${up}` });
    const cmdClass = (c) => (wrongCase ? c + ' bad' : c);

    // Kommentar
    if (up === 'REM') {
      segs.push({ t: first + rest, c: cmdClass('rem') });
      return { segs, issues };
    }

    // Text tippen
    if (STRING_CMDS.has(up)) {
      segs.push({ t: first, c: cmdClass('cmd') });
      const text = rest.replace(/^ /, '');
      if (!text.trim() && up !== 'STRINGLN') issues.push({ level: 'warn', msg: `${up} ohne Text` });
      if (up === 'STRING' || up === 'STRINGLN') {
        // Zeichen, die Bad USB nicht tippen kann, markieren
        const bad = new Set();
        for (const part of rest.split(/([^\x20-\x7e\t]+)/)) {
          if (!part) continue;
          if (/[^\x20-\x7e\t]/.test(part)) {
            segs.push({ t: part, c: 'str warn' });
            for (const ch of part) bad.add(ch);
          } else {
            segs.push({ t: part, c: 'str' });
          }
        }
        if (bad.size) {
          issues.push({
            level: 'warn',
            msg: `Bad USB kann diese Zeichen nicht tippen: ${[...bad].join(' ')}`,
          });
        }
      } else if (rest) {
        segs.push({ t: rest, c: 'str' });
      }
      return { segs, issues };
    }

    // Befehle mit Zahl
    if (NUMBER_CMDS.has(up)) {
      const val = rest.trim();
      const ok = /^\d+$/.test(val);
      if (!ok) {
        const example = up === 'REPEAT' ? 'REPEAT 3' : up === 'ALTCHAR' ? 'ALTCHAR 64' : up + ' 500';
        issues.push({ level: 'error', msg: `${up} braucht eine Zahl, z. B. „${example}“` });
      }
      segs.push({ t: first, c: cmdClass(!ok && !val ? 'cmd bad' : 'cmd') });
      if (rest) segs.push({ t: rest, c: ok ? 'num' : 'num bad' });
      return { segs, issues };
    }

    // sonstige Befehle (Argumente werden nicht genauer geprüft)
    if (OTHER_CMDS.has(up)) {
      segs.push({ t: first, c: cmdClass('cmd') });
      if (rest) segs.push({ t: rest, c: 'arg' });
      if (up === 'WAIT_FOR_BUTTON_PRESS' && rest.trim()) {
        issues.push({ level: 'warn', msg: 'WAIT_FOR_BUTTON_PRESS erwartet nichts dahinter' });
      }
      return { segs, issues };
    }

    // Tastenkombination, z. B. "GUI r", "CTRL-ALT DELETE", "ENTER"
    const tokens = (first + rest).split(/(\s+)/);
    let reportedCase = wrongCase;
    for (const tok of tokens) {
      if (!tok) continue;
      if (/^\s+$/.test(tok)) {
        segs.push({ t: tok });
        continue;
      }
      if (MODIFIERS.has(tok)) segs.push({ t: tok, c: 'mod' });
      else if (KEYS.has(tok)) segs.push({ t: tok, c: 'key' });
      else if (/^[\x21-\x7e]$/.test(tok)) segs.push({ t: tok, c: 'key' });
      else {
        const u = tok.toUpperCase();
        if (MODIFIERS.has(u) || KEYS.has(u)) {
          if (!reportedCase) issues.push({ level: 'error', msg: `„${tok}“ muss großgeschrieben werden: ${u}` });
          reportedCase = false;
        } else {
          issues.push({ level: 'warn', msg: `Unbekannter Befehl oder Taste: „${tok}“` });
        }
        segs.push({ t: tok, c: 'bad' });
      }
    }
    return { segs, issues };
  }

  const api = { analyzeLine, MODIFIERS, KEYS };
  root.Ducky = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
