import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

export interface CheckResult {
  problems: number;
  summary: string;
}

/** One snapshot per run. Standalone syntax checks need no type checker or declaration build. */
export class SourceIndex {
  private readonly texts = new Map<string, string>();
  private readonly sources = new Map<string, ts.SourceFile>();
  private readonly trees = new Map<string, string[]>();
  private program?: ts.Program;

  files(root: string): string[] {
    let files = this.trees.get(root);
    if (!files) {
      files = [];
      for (const name of readdirSync(root)) {
        if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
        const path = join(root, name);
        if (statSync(path).isDirectory()) files.push(...this.files(path));
        else files.push(path);
      }
      this.trees.set(root, files);
    }
    return files;
  }

  text(path: string): string {
    let text = this.texts.get(path);
    if (text === undefined) {
      text = this.program?.getSourceFile(path)?.text ?? readFileSync(path, 'utf8');
      this.texts.set(path, text);
    }
    return text;
  }

  source(path: string): ts.SourceFile {
    let source = this.program?.getSourceFile(path) ?? this.sources.get(path);
    if (!source) {
      source = ts.createSourceFile(path, this.text(path), ts.ScriptTarget.Latest, true);
      this.sources.set(path, source);
    }
    return source;
  }

  webProgram(): ts.Program {
    if (!this.program) {
      const config = join(import.meta.dir, '../packages/web/tsconfig.json');
      const cfg = ts.getParsedCommandLineOfConfigFile(config, {}, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (d) => {
          throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        },
      });
      if (!cfg) throw new Error('packages/web/tsconfig.json did not parse');
      // Analyze source even on a fresh checkout. The host sets parents for the UI and Escape visitors.
      const host = ts.createCompilerHost(cfg.options, true);
      this.program = ts.createProgram({ rootNames: cfg.fileNames, options: cfg.options, host });
    }
    return this.program;
  }
}

export function standalone(result: CheckResult) {
  (result.problems ? console.error : console.log)(result.summary);
  if (result.problems) process.exitCode = 1;
}
