import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import "./menu-ui.css";
import MemorySettings from "./MemorySettings";
import {
  ChevronRight,
  ChevronLeft,
  CircleUserRound,
  Pencil,
  Smile,
  Sun,
  Download,
  FileText,
  RotateCcw,
  LogOut,
  Settings,
  Trash,
  UserRound,
  X,
} from "lucide-react";
import { clearSyncedNotesForLogout, loadTrash, syncKnowledgeBeforeBackup } from "../store";
import { exportKnowledgeBackup, exportMarkdown, importKnowledgeBackup, readVolumes, volumeFile, type Archive, type ImportSource } from "../services/knowledgeBackup";
import { backupAsTree, parseKnowledgeBackup } from "../utils/knowledgeBackup";
import { useWorkspaceSlice } from "../store/selectors";
import {
  isMemoryEnabled,
  loadMemorySettings,
  setMemoryEnabled,
} from "../services/memories";
import {
  createKnowledgeZipBlob,
  downloadBlob,
  makeKnowledgeBackupName,
  makeKnowledgeJsonName,
} from "../utils/exportKnowledgeZip";
import {
  confirmEmailChange,
  requestEmailChange,
  type AuthSession,
} from "../services/auth";
import OverlayDialog, { useSurfacePresence } from "./OverlayDialog";
import "./account-menu.css";

export type AppView = "knowledge";
type ThemeMode = "light" | "dark";
const settingsNav = [
  { page: "email", label: "账号", Icon: CircleUserRound },
  { page: "appearance", label: "外观", Icon: Sun },
  { page: "memory", label: "记忆", Icon: Smile },
  { page: "data", label: "导入与导出", Icon: Download },
] as const;
type SettingsPage = (typeof settingsNav)[number]["page"] | "trash";

export interface AccountMenuProps {
  themeMode: ThemeMode;
  onThemeModeChange: (mode: ThemeMode) => void;
  userEmail: string;
  userEmailVerified?: boolean;
  userName?: string;
  onChangeDisplayName?: (displayName: string) => Promise<void>;
  onEmailChanged?: (session: AuthSession) => void;
  onSignOut: () => void | Promise<void>;
  compact?: boolean;
  active?: boolean;
  trashCount?: number;
}

function DisplayNameSettings({ name, onSave }: { name: string; onSave: (displayName: string) => Promise<void> }) {
  const formId = useId();
  const actionRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const canSave = !!draft?.trim() && draft.trim() !== name;

  async function save() {
    if (draft === null || !canSave || busy) return;
    setBusy(true);
    setError("");
    try {
      await onSave(draft.trim());
      setDraft(null);
      requestAnimationFrame(() => actionRef.current?.focus({ preventScroll: true }));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "显示名称保存失败");
    } finally {
      setBusy(false);
    }
  }

  return <>
    <div className="nf-email-row">
      <h3>显示名称</h3>
      <div className="nf-email-address"><span>{name || "我的账号"}</span></div>
      <button ref={actionRef} type="button" className="nf-email-action"
        aria-label={draft === null ? "编辑显示名称" : "取消编辑显示名称"}
        aria-expanded={draft !== null} aria-controls={draft === null ? undefined : formId} disabled={busy}
        onClick={() => {
          setError("");
          if (draft === null) {
            setDraft(name);
            requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
          } else {
            setDraft(null);
          }
        }}><Pencil size={14} strokeWidth={1.65} aria-hidden="true" />{draft === null ? "编辑" : "取消"}</button>
    </div>
    {draft !== null && <form className="nf-email-form" id={formId} onSubmit={event => { event.preventDefault(); void save(); }}>
      <label htmlFor={formId + "-name"}>新的显示名称</label>
      <div className="nf-email-controls">
        <input ref={inputRef} id={formId + "-name"} type="text" autoComplete="nickname" maxLength={60} disabled={busy}
          value={draft} className="nf-input" onChange={event => { setDraft(event.target.value); setError(""); }} />
        <button type="submit" className="nf-button nf-primary" disabled={!canSave || busy}>{busy ? "保存中…" : "保存"}</button>
      </div>
      {error && <p className="nf-notice nf-error" role="alert">{error}</p>}
    </form>}
  </>;
}

export default function AccountMenu({
  themeMode,
  onThemeModeChange,
  userEmail,
  userEmailVerified = false,
  userName,
  onEmailChanged,
  onChangeDisplayName,
  onSignOut,
  compact = false,
  active = true,
  trashCount = 0,
}: AccountMenuProps) {
  const [accountOpen, setAccountOpen] = useState(false);
  useEffect(() => { if (!active) setAccountOpen(false); }, [active]);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<SettingsPage>("email");
  const [summaryOpen, setSummaryOpen] = useState(false);
  const summaryButtonRef = useRef<HTMLButtonElement>(null);
  const trashButtonRef = useRef<HTMLButtonElement>(null);
  const settingsBackRef = useRef<HTMLButtonElement>(null);
  const accountPresent = useSurfacePresence(accountOpen);
  const [memoryEnabledState, setMemoryEnabledState] = useState(isMemoryEnabled);
  const [memorySettingLoading, setMemorySettingLoading] = useState(false);
  const [memorySettingError, setMemorySettingError] = useState("");
  const [emailOpen, setEmailOpen] = useState(false);
  const [emailDraft, setEmailDraft] = useState("");
  const [emailCode, setEmailCode] = useState("");
  const [oldCode, setOldCode] = useState("");
  const [emailCodeSent, setEmailCodeSent] = useState(false);
  const [emailLoading, setEmailLoading] = useState(false);
  const [emailError, setEmailError] = useState("");
  const [emailMessage, setEmailMessage] = useState("");
  const emailActionRef = useRef<HTMLButtonElement>(null);
  const emailInputRef = useRef<HTMLInputElement>(null);
  const emailCodeRef = useRef<HTMLInputElement>(null);
  const [importStatus, setImportStatus] = useState("");
  const [exportStatus, setExportStatus] = useState("");
  const [dataBusy, setDataBusy] = useState(false);
  const dataOwner = useRef<symbol | null>(null);
  const [archive, setArchive] = useState<Archive | null>(null);
  const [onlyCurrent, setOnlyCurrent] = useState(false);
  const pendingImport = useRef<{backup: ImportSource; requestId:string} | null>(null);
  useLayoutEffect(() => {
    // Logging out unmounts this menu. A delayed response must never start
    // a download or upload the next part on a subsequent session.
    dataOwner.current = Symbol();
    pendingImport.current = null;
    setArchive(null);
    setOnlyCurrent(false);
    setDataBusy(false);
    setImportStatus("");
    setExportStatus("");
    return () => {
      dataOwner.current = null;
      pendingImport.current = null;
    };
  }, [userEmail]);
  const accountRef = useRef<HTMLDivElement>(null);
  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const focusFirstAction = useRef(false);
  const accountPanelRef = useRef<HTMLDivElement>(null);
  const accountPanelId = useId();
  const importInputRef = useRef<HTMLInputElement>(null);
  const emailLocalPart = userEmail.split("@")[0];
  const displayName = userName?.trim();
  const visibleName = displayName && !displayName.includes("@") &&
    !(displayName === emailLocalPart && /^\d+$/.test(emailLocalPart)) ? displayName : "";
  const accountPrimary = visibleName || "我的账号";
  const avatarText = Array.from(accountPrimary)[0].toLocaleUpperCase();
  const avatar = accountPrimary !== "我的账号" && /\p{L}/u.test(avatarText) ? avatarText : <UserRound size={17} strokeWidth={1.6} aria-hidden="true" />;
  const settingsScrollRef = useRef<HTMLDivElement>(null);
  const { reloadWorkspace, deletedNotes, restoreDeletedNote, selectedFileId } = useWorkspaceSlice();
  const [trashCursor, setTrashCursor] = useState<string>();
  const [trashError, setTrashError] = useState("");
  const [loadingTrash, setLoadingTrash] = useState(false);
  async function refreshTrash(cursor?: string) {
    setTrashError("");
    setLoadingTrash(true);
    try { setTrashCursor(await loadTrash(cursor)); }
    catch { setTrashError("回收站加载失败，请重试"); }
    finally { setLoadingTrash(false); }
  }
  useEffect(() => {
    if (settingsOpen && settingsPage === "trash") void refreshTrash();
  }, [settingsOpen, settingsPage, userEmail]);
  const isDark = themeMode === "dark";

  useEffect(() => {
    if (settingsScrollRef.current) settingsScrollRef.current.scrollTop = 0;
    if (settingsOpen && settingsPage === "trash") settingsBackRef.current?.focus({ preventScroll: true });
  }, [settingsPage, settingsOpen]);

  useEffect(() => {
    if (!accountOpen) return;

    // A pointer opens the panel without selecting an action. Tab then enters it.
    const panel = accountPanelRef.current;
    const target = focusFirstAction.current ? panel?.querySelector("button") : panel;
    target?.focus({ preventScroll: true });

    const handleOutsideInteraction = (event: Event) => {
      // Browser activation can focus the page itself without navigating away from the disclosure.
      if (event.type === "focusin" && (event.target === document.body || event.target === document.documentElement)) return;
      if (!accountRef.current?.contains(event.target as Node)) {
        setAccountOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        setAccountOpen(false);
        accountButtonRef.current?.focus({ preventScroll: true });
      }
    };

    document.addEventListener("pointerdown", handleOutsideInteraction);
    document.addEventListener("focusin", handleOutsideInteraction);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handleOutsideInteraction);
      document.removeEventListener("focusin", handleOutsideInteraction);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [accountOpen]);

  useEffect(() => {
    if (!emailOpen || emailLoading || settingsPage !== "email" || !settingsOpen) return;
    if (emailCodeSent) emailCodeRef.current?.focus({ preventScroll: true });
    else emailInputRef.current?.focus({ preventScroll: true });
  }, [emailOpen, emailCodeSent, emailLoading, settingsPage, settingsOpen]);

  useEffect(() => {
    let cancelled = false;
    setMemorySettingLoading(true);
    loadMemorySettings()
      .then((settings) => {
        if (!cancelled) setMemoryEnabledState(settings.memoryEnabled);
      })
      .catch(() => {
        if (!cancelled) setMemoryEnabledState(isMemoryEnabled());
      })
      .finally(() => {
        if (!cancelled) setMemorySettingLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [userEmail]);

  const handleExport = async (format: "zip" | "json") => {
    const owner = dataOwner.current;
    setDataBusy(true);setExportStatus("正在导出…");
    try {
      await syncKnowledgeBeforeBackup();
      if(dataOwner.current!==owner)return;
      setArchive(null);
      if (format === "zip") {
        if (onlyCurrent && !selectedFileId) throw new Error("请先选择一篇笔记");
        const backup = await exportMarkdown(onlyCurrent ? selectedFileId! : undefined);
        if (dataOwner.current !== owner) return;
        const {treeData,fileContents}=backupAsTree(backup);
        downloadBlob(createKnowledgeZipBlob(treeData,fileContents),makeKnowledgeBackupName());
      } else {
        const result = await exportKnowledgeBackup(() => dataOwner.current === owner);
        if (dataOwner.current !== owner) return;
        setArchive(result.archive);
        const name = makeKnowledgeJsonName();
        downloadBlob(result.file, result.archive ? name.replace(/\.json$/, ".nfb") : name);
      }
      setExportStatus("已导出");
    } catch(error) {if(dataOwner.current===owner)setExportStatus(error instanceof Error?error.message:"导出失败");}
    finally {if(dataOwner.current===owner)setDataBusy(false);}
  };

  const runImport = async () => {
    if(!pendingImport.current)return;
    const pending=pendingImport.current;
    const owner = dataOwner.current;
    const result=await importKnowledgeBackup(pending.backup, pending.requestId, () => dataOwner.current === owner && pendingImport.current === pending);
    if(dataOwner.current!==owner||pendingImport.current!==pending)return;
    pendingImport.current=null;
    reloadWorkspace(result.selectedNoteId);
    setImportStatus(`已导入 ${result.notesCreated} 篇笔记`);
  };

  const handleImportKnowledge = async (files: FileList | null) => {
    if(!files?.length||dataBusy)return;
    const owner = dataOwner.current;
    setDataBusy(true);setImportStatus("正在解析导入文件…");
    try {
      // One archive per transaction keeps retry identity and failures unambiguous.
      const separate = /\.nfbpart$/i.test(files[0].name);
      if (files.length > 1 && !Array.from(files).every(f => /\.nfbpart$/i.test(f.name))) {
        throw new Error("一次请选择一份备份，或同一份备份的全部分卷。");
      }
      const backup = separate || /\.nfb$/i.test(files[0].name)
        ? await readVolumes(Array.from(files), separate) : await parseKnowledgeBackup(files[0]);
      if(dataOwner.current!==owner)return;
      pendingImport.current={backup,requestId:crypto.randomUUID()};
      setImportStatus("正在保存导入数据…");
      await runImport();
    } catch(error) {if(dataOwner.current===owner)setImportStatus(error instanceof Error?error.message:"导入失败");}
    finally {if(dataOwner.current===owner){setDataBusy(false);if(importInputRef.current)importInputRef.current.value="";}}
  };

  const retryImport = async () => {
    const owner = dataOwner.current;
    setDataBusy(true);setImportStatus("正在重试导入…");
    try {await runImport();}
    catch(error){if(dataOwner.current===owner)setImportStatus(error instanceof Error?error.message:"导入失败");}
    finally {if(dataOwner.current===owner)setDataBusy(false);}
  };

  const handleRequestEmailCode = async () => {
    setEmailError("");
    setEmailMessage("");
    setEmailLoading(true);
    try {
      const result = await requestEmailChange(emailDraft.trim());
      setEmailCodeSent(true);
      setOldCode(result.oldDevelopmentCode ?? "");
      setEmailMessage(result.message);
      if (result.developmentCode) {
        setEmailCode(result.developmentCode);
        setEmailMessage("开发环境验证码已自动填入。");
      }
    } catch (error) {
      setEmailError(error instanceof Error ? error.message : "验证码发送失败");
    } finally {
      setEmailLoading(false);
    }
  };

  const toggleEmailForm = () => {
    setEmailDraft("");
    setEmailCode("");
    setOldCode("");
    setEmailCodeSent(false);
    setEmailError("");
    setEmailMessage("");
    setEmailOpen(!emailOpen);
  };

  const handleConfirmEmail = async () => {
    setEmailError("");
    setEmailMessage("");
    setEmailLoading(true);
    try {
      const nextSession = await confirmEmailChange(emailDraft.trim(), emailCode.trim(), oldCode.trim());
      onEmailChanged?.(nextSession);
      setEmailCodeSent(false);
      setEmailCode("");
      setEmailDraft("");
      setEmailOpen(false);
      setOldCode("");
      setEmailMessage(nextSession.noticeSent === false ? "登录邮箱已更新，原邮箱通知未送达。" : "登录邮箱已更新");
      requestAnimationFrame(() => emailActionRef.current?.focus({ preventScroll: true }));
    } catch (error) {
      setEmailError(error instanceof Error ? error.message : "邮箱验证失败");
    } finally {
      setEmailLoading(false);
    }
  };

  const handleMemoryEnabledChange = async () => {
    const next = !memoryEnabledState;
    setMemoryEnabledState(next);
    setMemorySettingError("");
    setMemorySettingLoading(true);
    try {
      const settings = await setMemoryEnabled(next);
      setMemoryEnabledState(settings.memoryEnabled);
    } catch (error) {
      setMemoryEnabledState(!next);
      setMemorySettingError(error instanceof Error ? error.message : "记忆设置保存失败");
    } finally {
      setMemorySettingLoading(false);
    }
  };

  const openSettings = () => {
    // Capture a stable return target before the menu disappears.
    accountButtonRef.current?.focus({ preventScroll: true });
    setAccountOpen(false);
    setSettingsPage("email");
    setSummaryOpen(false);
    setSettingsOpen(true);
  };
  const closeSummary = () => {
    setSummaryOpen(false);
    requestAnimationFrame(() => summaryButtonRef.current?.focus({ preventScroll: true }));
  };
  const returnFromTrash = () => {
    setSettingsPage("data");
    requestAnimationFrame(() => trashButtonRef.current?.focus({ preventScroll: true }));
  };
  const closeSettings = () => {
    if (summaryOpen) closeSummary();
    else setSettingsOpen(false);
  };
  const settingsLabel = settingsNav.find(item => item.page === settingsPage)?.label ?? "回收站";
  const canSubmitEmail = Boolean(emailDraft.trim());

  return (
    <div ref={accountRef} data-compact={compact} data-theme={themeMode} className="nf-settings-system account-menu-root relative shrink-0 overflow-visible w-full">
      <button ref={accountButtonRef} type="button" className="nf-account-trigger"
        onClick={event => {
          focusFirstAction.current = event.detail === 0;
          setAccountOpen(open => !open);
        }}
        aria-label={accountPrimary + "的账号菜单"} aria-expanded={accountOpen}
        aria-controls={accountPresent ? accountPanelId : undefined} aria-haspopup="dialog">
        <span className="nf-avatar" aria-hidden="true">{avatar}</span>
        {!compact && <span className="nf-username">{accountPrimary}</span>}
      </button>

      {accountPresent && (
        <div ref={accountPanelRef} id={accountPanelId} tabIndex={-1} role="dialog" aria-label="账号操作"
          className="nf-account-popover" data-open={accountOpen} inert={!accountOpen} aria-hidden={!accountOpen || undefined}>
          <div className="nf-account-heading"><span className="nf-avatar" aria-hidden="true">{avatar}</span><span className="nf-username">{accountPrimary}</span></div>
          <div className="nf-account-separator" aria-hidden="true" />
          <button type="button" className="nf-menu-item" onClick={openSettings}><Settings size={17} strokeWidth={1.6} />设置</button>
          <div className="nf-account-separator" aria-hidden="true" />
          <button type="button" className="nf-menu-item nf-account-signout" onClick={() => { setAccountOpen(false); void onSignOut(); }}><LogOut size={17} strokeWidth={1.6} />退出登录</button>
        </div>
      )}

      <OverlayDialog open={settingsOpen} onClose={closeSettings}
        onEscape={settingsPage === "trash" ? returnFromTrash : closeSettings}
        label={summaryOpen ? "记忆摘要" : "设置"} themeMode={themeMode} className="nf-settings-dialog">
        <div className="nf-settings-layout" inert={summaryOpen} aria-hidden={summaryOpen || undefined}>
          <aside className="nf-settings-sidebar">
            <h2>设置</h2>
            <nav aria-label="设置分类">
              {settingsNav.map(({ page, label, Icon }) => (
                <button key={page} type="button" aria-current={(settingsPage === page || (settingsPage === "trash" && page === "data")) ? "page" : undefined}
                  onClick={() => setSettingsPage(page)}>
                  <Icon size={16} strokeWidth={1.65} aria-hidden="true" /><span>{label}</span>
                </button>
              ))}
            </nav>
          </aside>
          <div className="nf-settings-content">
            <header className="nf-content-heading" data-detail={settingsPage === "trash"}>
              {settingsPage === "trash" && <button ref={settingsBackRef} type="button" className="nf-icon-button" aria-label="返回导入与导出" onClick={returnFromTrash}><ChevronLeft size={17} strokeWidth={1.6} /></button>}
              <h2>{settingsLabel}</h2>
              <button type="button" className="nf-icon-button nf-settings-close" data-dialog-initial-focus aria-label="关闭设置" onClick={closeSettings}><X size={17} strokeWidth={1.6} /></button>
            </header>
            <div ref={settingsScrollRef} className="nf-settings-scroll" data-page={settingsPage}>
              <section key={settingsPage} className="nf-settings-page" aria-label={settingsLabel + "内容"}>
                {settingsPage === "appearance" && <div className="nf-settings-line">
                  <h3>显示模式</h3>
                  <div className="nf-segment" role="group" aria-label="显示模式">
                    <button type="button" aria-pressed={!isDark} onClick={() => onThemeModeChange("light")}>浅色</button>
                    <button type="button" aria-pressed={isDark} onClick={() => onThemeModeChange("dark")}>深色</button>
                  </div>
                </div>}
                {settingsPage === "memory" && <>
                  <div className="nf-settings-line">
                    <div><h3>长期记忆</h3><p>开启后可从对话中学习。关闭后停止学习和调用，已保存的记忆仍可单独删除。</p></div>
                    <button type="button" role="switch" className="nf-switch" onClick={() => void handleMemoryEnabledChange()}
                      disabled={memorySettingLoading} aria-checked={memoryEnabledState} aria-label="长期记忆"><span /></button>
                  </div>
                  {memorySettingError && <p className="nf-notice nf-error" role="alert">{memorySettingError}</p>}
                  <div className="nf-settings-line">
                    <div><h3>记忆摘要</h3><p>查看和管理 AI 记住的内容。</p></div>
                    <button ref={summaryButtonRef} type="button" className="nf-button nf-settings-action" aria-haspopup="dialog" onClick={() => setSummaryOpen(true)}>查看摘要</button>
                  </div>
                </>}

                {settingsPage === "email" && <div className="nf-email-settings">
                  {onChangeDisplayName && <DisplayNameSettings key={userEmail} name={visibleName} onSave={onChangeDisplayName} />}
                  <div className="nf-email-row">
                    <h3>登录邮箱</h3>
                    <div className="nf-email-address"><span>{userEmail}</span><small>{userEmailVerified ? "已验证" : "待验证"}</small></div>
                    <button ref={emailActionRef} type="button" className="nf-email-action" aria-expanded={emailOpen}
                      aria-controls={emailOpen ? accountPanelId + "-email-form" : undefined} disabled={emailLoading} onClick={toggleEmailForm}>
                      <Pencil size={14} strokeWidth={1.65} aria-hidden="true" />更换邮箱
                    </button>
                  </div>
                  {emailOpen && <form className="nf-email-form" id={accountPanelId + "-email-form"} noValidate onSubmit={event => {
                    event.preventDefault();
                    if (!emailLoading && canSubmitEmail && (!emailCodeSent || (emailCode.length === 6 && oldCode.length === 6))) {
                      void (emailCodeSent ? handleConfirmEmail() : handleRequestEmailCode());
                    }
                  }}>
                    <label htmlFor={accountPanelId + "-email"}>新邮箱</label>
                    <div className="nf-email-controls">
                      <input ref={emailInputRef} id={accountPanelId + "-email"} type="email" autoComplete="email" required disabled={emailLoading}
                        value={emailDraft} onChange={event => {
                          setOldCode("");
                          setEmailDraft(event.target.value);
                          setEmailCodeSent(false);
                          setEmailCode("");
                          setEmailError("");
                          setEmailMessage("");
                        }} className="nf-input" placeholder="name@example.com" />
                      {!emailCodeSent && <button type="submit" className="nf-button nf-primary" disabled={emailLoading || !canSubmitEmail}>
                        {emailLoading ? "发送中…" : "发送验证码"}
                      </button>}
                    </div>
                    {emailCodeSent && <div className="nf-email-verification">
                      <label htmlFor={accountPanelId + "-owner-code"}>原邮箱验证码</label>
                      <input id={accountPanelId + "-owner-code"} className="nf-input" value={oldCode} disabled={emailLoading}
                        onChange={event => setOldCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                        autoComplete="off" maxLength={6} inputMode="numeric" placeholder="原邮箱收到的 6 位验证码" />
                      <label htmlFor={accountPanelId + "-code"}>新邮箱验证码</label>
                      <div className="nf-email-controls">
                        <input ref={emailCodeRef} id={accountPanelId + "-code"} value={emailCode} onChange={event => setEmailCode(event.target.value.replace(/\D/g, "").slice(0, 6))}
                          disabled={emailLoading} inputMode="numeric" autoComplete="one-time-code" maxLength={6} className="nf-input" placeholder="6 位验证码" />
                        <button type="submit" className="nf-button nf-primary" disabled={emailLoading || emailCode.length !== 6 || oldCode.length !== 6}>
                          {emailLoading ? "验证中…" : "确认更换"}
                        </button>
                      </div>
                    </div>}
                    {emailError && <p className="nf-notice nf-error" role="alert">{emailError}</p>}
                    {emailMessage && <p className="nf-notice" role="status">{emailMessage}</p>}
                  </form>}
                  {!emailOpen && emailMessage && <p className="nf-email-message nf-notice" role="status">{emailMessage}</p>}
                </div>}

                {settingsPage === "data" && <>
                  <div className="nf-settings-line">
                    <div><h3>导入笔记</h3><p>支持 Markdown、ZIP、JSON 和 NFB。分卷请一次选全。</p></div>
                    <button type="button" className="nf-button nf-settings-action" disabled={dataBusy || !!pendingImport.current} onClick={() => importInputRef.current?.click()}>选择文件</button>
                    <input ref={importInputRef} type="file" multiple accept=".md,.markdown,.zip,.nfb,.nfbpart,.json,text/markdown,application/zip,application/json" hidden onChange={(event) => void handleImportKnowledge(event.target.files)} />
                  </div>
                  {importStatus && <p className="nf-notice" role="status">{importStatus}</p>}
                  {pendingImport.current && !dataBusy && <div className="flex gap-2"><button type="button" className="nf-button" onClick={() => void retryImport()}>重试导入</button><button type="button" className="nf-button" onClick={() => {pendingImport.current=null;setImportStatus("已停止重试，请刷新确认服务端结果");}}>停止重试</button></div>}
                  <div className="nf-settings-line">
                    <div><h3>导出 Markdown 文件</h3><p id={accountPanelId + "-export-markdown"}>导出笔记正文，不含历史与附件。</p>
                      {selectedFileId && <label className="text-xs"><input type="checkbox" checked={onlyCurrent}
                        onChange={e => setOnlyCurrent(e.target.checked)} /> 仅当前笔记</label>}</div>
                    <button type="button" className="nf-button nf-settings-action" aria-label="导出 Markdown 文件" aria-describedby={accountPanelId + "-export-markdown"} disabled={dataBusy} onClick={() => void handleExport("zip")}>导出</button>
                  </div>
                  <div className="nf-settings-line">
                    <div><h3>导出知识库备份</h3><p id={accountPanelId + "-export-backup"}>用于恢复目录、笔记、历史版本和附件。不含聊天与长期记忆。</p></div>
                    <button type="button" className="nf-button nf-settings-action" aria-label="导出知识库备份" aria-describedby={accountPanelId + "-export-backup"} disabled={dataBusy} onClick={() => void handleExport("json")}>导出</button>
                  </div>
                  {archive && <div className="nf-notice">
                    已下载包含全部分卷的 NFB。也可逐卷另存，恢复时请同时选中全部分卷。
                    <div className="flex flex-wrap gap-2">{archive.parts.map((_, i) => (
                      <button key={i} type="button" className="nf-button" onClick={() =>
                        downloadBlob(volumeFile(archive, i), `noteflow-${JSON.parse(archive.header).sha256.slice(0,8)}-${i+1}.nfbpart`)}>
                        第 {i+1} 卷
                      </button>))}</div>
                  </div>}
                  <div className="nf-settings-line">
                    <div><h3>共用设备</h3><p>清除本账号已同步的本机笔记副本并退出。未同步时会停止清除。</p></div>
                    <button type="button" className="nf-button nf-settings-action" disabled={dataBusy} onClick={async () => {
                      setDataBusy(true);
                      try {
                        const owner = dataOwner.current;
                        await clearSyncedNotesForLogout();
                        if (dataOwner.current === owner) await onSignOut();
                      } catch (error) {
                        setExportStatus(error instanceof Error ? error.message : "未完成清除，请检查同步状态。");
                      } finally { setDataBusy(false); }
                    }}>清除并退出</button>
                  </div>
                  {exportStatus && <p className="nf-notice" role="status">{exportStatus}</p>}
                  <button type="button" ref={trashButtonRef} className="nf-row nf-settings-trash-entry" onClick={() => setSettingsPage("trash")}><span>从回收站恢复</span><span className="nf-row-end">{trashCount || ""}<ChevronRight size={15} aria-hidden="true" /></span></button>
                </>}

                {settingsPage === "trash" && <div className="nf-settings-detail">
                  {trashError && <button className="nf-button" onClick={() => void refreshTrash()}>{trashError}</button>}
                  {loadingTrash && <p>正在读取回收站…</p>}
                  {deletedNotes.length === 0 && !loadingTrash && !trashError ? <div className="nf-empty"><Trash size={24} strokeWidth={1.6} /><span>回收站是空的</span></div> : <>
                    <p className="nf-notice">{deletedNotes.length} 篇已删除笔记</p>
                    {deletedNotes.map((note) => <div key={note.id} className="nf-record nf-trash-record">
                      <FileText size={17} strokeWidth={1.6} /><div className="nf-record-main"><p className="nf-record-title">{note.title}</p><p className="nf-record-meta">已移至回收站</p></div>
                      <button type="button" className="nf-button" aria-label={"恢复 " + note.title} onClick={() => restoreDeletedNote(note.id)}><RotateCcw size={14} strokeWidth={1.6} className="inline mr-1" />恢复</button>
                    </div>)}
                  </>}
                  {trashCursor && !trashError && <button className="nf-button" disabled={loadingTrash}
                    onClick={() => void refreshTrash(trashCursor)}>加载更多</button>}
                </div>}

              </section>
            </div>
          </div>
        </div>
        {summaryOpen && <MemorySettings key={userEmail} onClose={closeSummary} />}
      </OverlayDialog>
    </div>
  );
}
