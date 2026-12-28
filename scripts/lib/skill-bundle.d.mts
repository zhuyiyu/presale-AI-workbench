export declare const SKILL_BUNDLE_PREFIX: 'agent-workbench';

export interface SkillBundleManifestEntry {
  readonly name: string;
  readonly relativePath: string;
  readonly source: 'skill' | 'mcp';
}

export declare const SKILL_BUNDLE_MANIFEST: readonly SkillBundleManifestEntry[];

export interface SkillBundleEntry {
  name: string;
  relativePath: string;
  data: Buffer;
  sha256: string;
  size: number;
}

export interface ZipInputEntry {
  name: string;
  data: Buffer | Uint8Array;
}

export declare function crc32(buffer: Buffer | Uint8Array): number;

export declare function collectSkillFiles(options: {
  skillDir: string;
  mcpPath: string;
  rootDir?: string;
}): SkillBundleEntry[];

export declare function buildZipArchive(entries: ReadonlyArray<ZipInputEntry>): Buffer;
