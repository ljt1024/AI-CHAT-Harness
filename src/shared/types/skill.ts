/** One entry of `/api/skills`: installed by this account, or a shared built-in. */
export interface SkillOption {
  id: string;
  name: string;
  /** First line or so of SKILL.md, used by the `/` menu to explain the name. */
  summary?: string;
  /** Seeded with the deployment; shared by every account and not removable. */
  builtin?: boolean;
}
