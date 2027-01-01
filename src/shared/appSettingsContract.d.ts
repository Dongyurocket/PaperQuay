export * from './appSettingsContract.cjs';

declare module '../types/reader' {
  interface ReaderSettings {
    mcpCustomSkillDirs?: string[];
  }
}
