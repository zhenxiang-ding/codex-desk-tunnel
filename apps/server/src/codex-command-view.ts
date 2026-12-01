import headless from '@xterm/headless';

// Codex implements some commands only in its interactive client. Consume its display on the
// server and expose plain text plus explicit navigation actions; never replay a submitted command.
export class CodexCommandView {
  private screen = new headless.Terminal({
    cols: 100,
    rows: 32,
    scrollback: 100,
    allowProposedApi: true,
  });
  private stage: 'starting' | 'typing' | 'sent' = 'starting';
  private pendingText = '';
  private lines: string[] = [];
  private revision = 0;
  private before = new Set<string>();
  private report?: (result: string) => void;
  private atPrompt = false;
  get readyForReply() {
    return this.stage === 'sent' && this.atPrompt && !this.settling && !this.working;
  }
  reply(text: string) {
    if (!this.readyForReply || !text.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text))
      throw Error('请先完成当前命令的选项，再发送消息。');
    this.atPrompt = false;
    this.lastInput = Date.now();
    this.stage = 'typing';
    this.pendingText = text;
    this.write('\x1b[200~' + text + '\x1b[201~');
  }
  private disposed = false;
  private queued = 0;
  private lastInput = 0;
  private startingTurns = new Set<string | number>();
  private activeTurns = new Set<string>();
  get working() {
    return this.startingTurns.size > 0 || this.activeTurns.size > 0;
  }
  get settling() {
    return this.queued > 0 || Date.now() - this.lastInput < 500;
  }
  observe(line: string, fromCli: boolean) {
    const f = JSON.parse(line);
    if (fromCli && ['turn/start', 'review/start', 'thread/compact/start'].includes(f.method))
      this.startingTurns.add(f.id);
    if (!fromCli && f.id != null && this.startingTurns.delete(f.id) && f.result?.turn?.id)
      this.activeTurns.add(f.result.turn.id);
    if (!fromCli && f.method === 'turn/started') this.activeTurns.add(f.params.turn.id);
    if (!fromCli && f.method === 'turn/completed') this.activeTurns.delete(f.params.turn.id);
  }
  readonly command: string;
  private write: (data: string) => void;
  constructor(command: string, write: (data: string) => void, report?: (result: string) => void) {
    this.report = report;
    this.command = command;
    this.write = write;
    // Answer cursor-position and device queries from the CLI, including during onboarding.
    this.screen.onData((data) => this.write(data));
  }
  output(data: string) {
    if (this.disposed) return;
    this.queued++;
    this.screen.write(data, () => {
      if (this.disposed) return;
      this.queued--;
      const buffer = this.screen.buffer.active;
      const at = buffer.baseY + buffer.cursorY;
      let prefix = buffer.getLine(at)?.translateToString(false, 0, buffer.cursorX) ?? '';
      for (let row = at; row > 0 && buffer.getLine(row)?.isWrapped; row--)
        prefix = (buffer.getLine(row - 1)?.translateToString(false) ?? '') + prefix;
      prefix = prefix.trim();
      this.atPrompt = prefix === '›';
      const lines: string[] = [];
      for (let row = Math.max(0, buffer.baseY - 60); row < buffer.baseY + this.screen.rows; row++) {
        const line = buffer.getLine(row)?.translateToString(true) ?? '';
        lines.push(line);
      }
      while (lines.length && !lines.at(-1)?.trim()) lines.pop();
      if (this.lines.join('\n') !== lines.join('\n')) {
        this.lines = lines;
        this.revision++;
      }
      if (this.stage === 'starting' && this.atPrompt) {
        this.before = new Set(lines.map((line) => line.trimEnd()));
        this.stage = 'typing';
        this.pendingText = this.command;
        this.write(this.command);
      } else if (this.stage === 'typing' && this.echoed(buffer, at)) {
        this.stage = 'sent';
        this.atPrompt = false;
        this.lastInput = Date.now();
        this.write('\r');
      } else if (
        this.stage === 'sent' &&
        this.atPrompt &&
        /^\/(?:mcp|warnings|debug-config|status|diff|ps)$/.test(this.command)
      ) {
        const result = lines
          .slice(0, at - Math.max(0, buffer.baseY - 60))
          .filter(
            (line) =>
              line.trim() && !this.before.has(line.trimEnd()) && line.trim() !== this.command,
          )
          .map((line) => line.trimEnd())
          .join('\n');
        if (result && this.report) {
          const report = this.report;
          this.report = undefined;
          report(result);
        }
      }
    });
  }
  private echoed(buffer: import('@xterm/headless').IBuffer, at: number) {
    // Ratatui wraps the composer itself. These rows have no xterm isWrapped flag. Compare the
    // suffix ending at the real cursor, also when the start of a long input has scrolled away.
    const squash = (value: string) => value.replace(/\s/gu, '');
    const expected = squash(this.pendingText);
    let visible = squash(buffer.getLine(at)?.translateToString(false, 0, buffer.cursorX) ?? '');
    for (let row = at; row >= buffer.baseY; row--) {
      if (visible.startsWith('›'))
        return visible.slice(1) === expected || /^›\[PastedContent\d+chars\]$/i.test(visible);
      if (row === buffer.baseY && visible.length >= 100 && expected.endsWith(visible)) return true;
      if (row > buffer.baseY)
        visible = squash(buffer.getLine(row - 1)?.translateToString(true) ?? '') + visible;
    }
    return false;
  }
  state() {
    return {
      lines: this.lines
        .filter((line, i, all) => line.trim() || (i > 0 && all[i - 1].trim()))
        .map((line) => line.trimEnd()),
      revision: this.revision,
      submitted: this.stage === 'sent',
    };
  }
  input(key: string, value?: string) {
    if (this.disposed || this.queued || this.stage === 'typing')
      throw Error('命令正在处理输入，请稍后重试。');
    this.lastInput = Date.now();
    if (key === 'text') {
      if (!value || /[\x00-\x1f\x7f-\x9f]/u.test(value)) throw Error('请输入单行文本。');
      this.write(value);
      return;
    }
    const keys: Record<string, string> = {
      up: '\x1b[A',
      down: '\x1b[B',
      left: '\x1b[D',
      right: '\x1b[C',
      enter: '\r',
      back: '\x1b',
      tab: '\t',
      space: ' ',
      backspace: '\x7f',
      pageUp: '\x1b[5~',
      pageDown: '\x1b[6~',
    };
    if (!Object.hasOwn(keys, key)) throw Error('不支持的按键。');
    this.write(keys[key]);
  }
  dispose() {
    this.disposed = true;
    this.screen.dispose();
  }
}
