import { useState, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { api, type ProjectInfo } from '../api.ts';
import { useIsMobile } from '../hooks/useIsMobile.ts';
import { useNativeBrowserOverlay } from '../hooks/useNativeBrowserOverlay.ts';
import {
  ROW_GRID_CLS,
  ROW_LABEL_CLS,
  ROW_INPUT_CLS,
  DIALOG_PRIMARY_BTN_CLS,
  DIALOG_GHOST_BTN_CLS,
} from '../lib/dialogStyles.ts';
import { FormDialog, RequiredMark } from './FormDialog.tsx';

interface Props {
  orgId?: string;
  onCreated: (project: ProjectInfo) => void;
  onClose: () => void;
}

// A project location may be a local directory (/Users/me/app) or a remote Git
// repository (https://github.com/org/repo). They land in different fields so the
// consumers of `repositories` (agent task context, project-tools) read the right
// one — previously the modal sent `url` while every consumer read `localPath`,
// so a typed location was silently dropped.
function isRemoteUrl(v: string): boolean {
  return /^(https?:\/\/|git@|ssh:\/\/|git:\/\/)/i.test(v);
}

export function NewProjectModal({ orgId, onCreated, onClose }: Props) {
  const { t } = useTranslation(['work', 'common']);
  useNativeBrowserOverlay(true);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [repoUrl, setRepoUrl] = useState('');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const [touched, setTouched] = useState(false);
  const isMobile = useIsMobile();

  const handleSubmit = useCallback(async (e?: React.FormEvent) => {
    e?.preventDefault();
    setTouched(true);
    if (!name.trim() || creating) return;
    setCreating(true);
    setError('');
    try {
      const loc = repoUrl.trim();
      const repos = loc
        ? [{
            ...(isRemoteUrl(loc) ? { url: loc } : { localPath: loc }),
            role: 'primary' as const,
          }]
        : [];
      const res = await api.projects.create({
        name: name.trim(),
        description: description.trim() || undefined,
        repositories: repos.length > 0 ? repos : undefined,
        orgId: orgId ?? 'default',
      } as Partial<ProjectInfo>);
      onCreated(res.project);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('project.failedToCreate'));
    }
    setCreating(false);
  }, [name, description, repoUrl, orgId, creating, onCreated, t]);

  const nameInvalid = touched && !name.trim();

  return (
    <FormDialog
      title={t('project.newProject')}
      subtitle={t('project.newProjectHint')}
      onClose={onClose}
      onSubmit={handleSubmit}
      error={error}
      footer={
        <>
          <button type="button" onClick={onClose} className={DIALOG_GHOST_BTN_CLS}>{t('common:cancel')}</button>
          <button type="submit" disabled={!name.trim() || creating} className={DIALOG_PRIMARY_BTN_CLS}>
            {creating ? t('common:creating') : t('project.createProject')}
          </button>
        </>
      }
    >
      <div className={ROW_GRID_CLS}>
        <label className={ROW_LABEL_CLS}>{t('project.projectName')}<RequiredMark /></label>
        <div>
          <input
            value={name}
            onChange={e => { setName(e.target.value); setError(''); }}
            onBlur={() => setTouched(true)}
            placeholder={t('project.projectNamePlaceholder')}
            className={`${ROW_INPUT_CLS} ${nameInvalid ? '!border-red-500' : ''}`}
            autoFocus={!isMobile}
          />
          {nameInvalid && <p className="text-[11px] text-red-400 mt-1">{t('project.projectNameRequired')}</p>}
        </div>

        <label className={ROW_LABEL_CLS}>{t('project.description')}</label>
        <textarea
          value={description}
          onChange={e => setDescription(e.target.value)}
          placeholder={t('project.descriptionPlaceholder')}
          className={`${ROW_INPUT_CLS} resize-none`}
          rows={2}
        />

        <label className={ROW_LABEL_CLS}>{t('project.repositoryUrl')}</label>
        <input
          value={repoUrl}
          onChange={e => setRepoUrl(e.target.value)}
          placeholder={t('project.repositoryPlaceholder')}
          className={ROW_INPUT_CLS}
        />
      </div>
    </FormDialog>
  );
}
