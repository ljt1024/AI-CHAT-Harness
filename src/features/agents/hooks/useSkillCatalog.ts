import { useEffect, useState } from 'react';
import { apiUrl } from '@/infrastructure/api';
import type { SkillOption } from '@/shared/types/skill';

/**
 * The skills the `/` menu offers.
 *
 * Fetched only when the menu can actually do something — a signed-in account
 * with a tool-capable model — because the endpoint refuses visitors and a failed
 * request would show up as an empty menu rather than as "sign in". Agent mode is
 * not required: choosing a skill is one of the ways to enter it.
 * `version` is the chat page's catalogue counter; installing or deleting a skill
 * mid-conversation bumps it and the list re-reads itself.
 */
export function useSkillCatalog(enabled: boolean, version = 0): SkillOption[] {
  const [skills, setSkills] = useState<SkillOption[]>([]);
  useEffect(() => {
    if (!enabled) {
      setSkills([]);
      return;
    }
    const controller = new AbortController();
    fetch(apiUrl('/skills'), { signal: controller.signal })
      .then(response => (response.ok ? response.json() : Promise.reject(new Error(String(response.status)))))
      .then(body => setSkills(Array.isArray(body.data) ? body.data : []))
      // A catalogue that failed to load must not break the composer; typing `/`
      // then simply shows nothing, which is also what "no skills" looks like.
      .catch(() => undefined);
    return () => controller.abort();
  }, [enabled, version]);
  return skills;
}
