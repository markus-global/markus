import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type TeamInfo } from '../api.ts';
import { TEAM_TINT_OPTIONS, teamTintIndex } from '../lib/teamTint.ts';
import { setTeamTintOverride, useTeamTintOverride } from '../lib/teamTintPrefs.ts';

/**
 * 团队设置卡片（W22）：名字 / 描述原地编辑 + 主题色选择。
 *
 * 合并进「概览」tab 后仍要满足两条：
 *  - 名字与描述点一下就能改（原地编辑，不再弹窗）；
 *  - 主题色可以人工指定，也可以「还原默认」——默认值永远是 teamId 哈希算出来的那个，
 *    所以「还原」= 删掉本地覆盖，不存在第三种状态。
 */
export function TeamSettingsCard({ team, onChanged }: { team: TeamInfo; onChanged: () => void }) {
  const { t } = useTranslation(['team', 'common', 'work']);
  const [editName, setEditName] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [editDesc, setEditDesc] = useState(false);
  const [descDraft, setDescDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const override = useTeamTintOverride(team.id);
  const defaultIndex = teamTintIndex(team.id);

  const saveName = async () => {
    const next = nameDraft.trim();
    if (!next) { setEditName(false); return; }
    if (next === team.name) { setEditName(false); return; }   // 没改就不发请求
    setSaving(true);
    try {
      await api.teams.update(team.id, { name: next });
      setEditName(false);
      onChanged();
    } catch { /* 保存失败保留输入态，用户可以重试 */ }
    setSaving(false);
  };

  const saveDesc = async () => {
    if (descDraft === (team.description ?? '')) { setEditDesc(false); return; }
    setSaving(true);
    try {
      await api.teams.update(team.id, { description: descDraft });
      setEditDesc(false);
      onChanged();
    } catch { /* 同上 */ }
    setSaving(false);
  };

  return (
    <div className="p-4 bg-surface-secondary rounded-xl border border-border-default space-y-4">
      {/* 团队名 —— 原地编辑 */}
      <div>
        <div className="text-xs text-fg-tertiary mb-1">{t('team:modals.createTeam.teamName')}</div>
        {editName ? (
          <input
            value={nameDraft}
            onChange={e => setNameDraft(e.target.value)}
            onBlur={() => void saveName()}
            onKeyDown={e => { if (e.key === 'Enter') void saveName(); if (e.key === 'Escape') setEditName(false); }}
            className="w-full bg-surface-elevated border border-border-default rounded-lg px-3 py-1.5 text-sm text-fg-primary focus:outline-none focus:border-brand-500"
            autoFocus
          />
        ) : (
          <button
            onClick={() => { setNameDraft(team.name); setEditName(true); }}
            className="group/name flex items-center gap-2 text-left"
            title={t('common:edit')}
          >
            <span className="text-sm">{team.name}</span>
            <span className="text-xs text-fg-tertiary opacity-0 group-hover/name:opacity-100 transition-opacity">{t('common:edit')}</span>
          </button>
        )}
      </div>

      {/* 描述 —— 原地编辑 */}
      <div>
        <div className="text-xs text-fg-tertiary mb-1">{t('work:project.description')}</div>
        {editDesc ? (
          <textarea
            value={descDraft}
            onChange={e => setDescDraft(e.target.value)}
            onBlur={() => void saveDesc()}
            onKeyDown={e => { if (e.key === 'Escape') setEditDesc(false); }}
            className="w-full bg-surface-elevated border border-border-default rounded-lg px-3 py-1.5 text-sm text-fg-primary resize-y focus:outline-none focus:border-brand-500"
            rows={3}
            autoFocus
          />
        ) : (
          <button
            onClick={() => { setDescDraft(team.description ?? ''); setEditDesc(true); }}
            className="group/desc flex items-center gap-2 text-left"
            title={t('common:edit')}
          >
            <span className="text-sm text-fg-secondary">{team.description || t('work:task.noDescription')}</span>
            <span className="text-xs text-fg-tertiary opacity-0 group-hover/desc:opacity-100 transition-opacity">{t('common:edit')}</span>
          </button>
        )}
      </div>

      {/* 主题色 —— 人工指定 / 还原哈希默认值 */}
      <div>
        <div className="flex items-center gap-2 mb-2">
          <span className="text-xs text-fg-tertiary">{t('teamProfile.themeColor')}</span>
          <span className="text-[10px] text-fg-muted">
            {override == null ? t('teamProfile.themeColorDefault') : `#${override + 1}`}
          </span>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {TEAM_TINT_OPTIONS.map(opt => {
            const active = (override ?? defaultIndex) === opt.index;
            return (
              <button
                key={opt.index}
                onClick={() => setTeamTintOverride(team.id, opt.index)}
                title={t('teamProfile.themeColor')}
                data-testid={`team-tint-${opt.index}`}
                className={`w-6 h-6 rounded-full transition-transform hover:scale-110 ${active ? 'ring-2 ring-offset-2 ring-offset-surface-secondary ring-fg-primary' : ''}`}
                style={{ backgroundColor: opt.swatch }}
              />
            );
          })}
          <button
            onClick={() => setTeamTintOverride(team.id, null)}
            data-testid="team-tint-reset"
            className="ml-1 px-2 py-1 text-[11px] rounded-md border border-border-default text-fg-secondary hover:text-fg-primary hover:bg-surface-elevated transition-colors"
          >
            {t('teamProfile.themeColorReset')}
          </button>
        </div>
      </div>
    </div>
  );
}
