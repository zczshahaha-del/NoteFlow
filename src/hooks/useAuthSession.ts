import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  loadCurrentSession,
  login,
  loginWithEmailCode,
  logout, logoutKey, pendingLogout, retryLogout,
  register,
  changeDisplayName,
  type AuthSession,
} from "../services/auth";
import { lockLocalWorkspace } from "../store";
import { sessionRejectedEvent } from "../services/api";

const authSessionQueryKey = ["auth-session"] as const;

export function useAuthSession() {
  const queryClient = useQueryClient();
  const sessionQuery = useQuery<AuthSession | null>({
    queryKey: authSessionQueryKey,
    queryFn: ({ signal }) => loadCurrentSession(signal),
    staleTime: Number.POSITIVE_INFINITY,
  });

  useEffect(() => {
    const recheck = () => {
      if (queryClient.getQueryData(authSessionQueryKey)) {
        void queryClient.invalidateQueries({ queryKey: authSessionQueryKey }, { cancelRefetch: false });
      }
    };
    window.addEventListener(sessionRejectedEvent, recheck);
    return () => window.removeEventListener(sessionRejectedEvent, recheck);
  }, [queryClient]);

  const updateSession = useCallback((nextSession: AuthSession | null) => {
    if (!nextSession) lockLocalWorkspace();
    void queryClient.cancelQueries({ queryKey: authSessionQueryKey });
    queryClient.setQueryData(authSessionQueryKey, nextSession);
  }, [queryClient]);

  const sessionId = sessionQuery.data?.sessionId;
  const updateDisplayName = useCallback(async (name: string) => {
    if (!sessionId) throw new Error("请刷新页面后重新登录。");
    const { id, displayName } = await changeDisplayName(name, sessionId);
    const current = queryClient.getQueryData<AuthSession | null>(authSessionQueryKey);
    if (current?.user.id !== id || current.sessionId !== sessionId) return;
    updateSession({ ...current, user: { ...current.user, displayName } });
  }, [queryClient, sessionId, updateSession]);

  const signIn = useCallback(async (email: string, password: string) => {
    updateSession(await login({ email, password }));
  }, [updateSession]);

  const signUp = useCallback(async (email: string, code: string) => {
    updateSession(await register({ email, code }));
  }, [updateSession]);

  const signInWithEmailCode = useCallback(async (email: string, code: string) => {
    updateSession(await loginWithEmailCode(email, code));
  }, [updateSession]);

  const [logoutNotice, setLogoutNotice] = useState("");
  const retry = useCallback(async () => {
    if (!pendingLogout()) return;
    try {
      await retryLogout();
      if (!pendingLogout()) setLogoutNotice("");
    } catch (error) {
      setLogoutNotice(error instanceof Error ? error.message : "服务器退出尚未确认。");
    }
  }, []);

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== logoutKey) return;
      if (event.newValue) {
        updateSession(null);
        queryClient.removeQueries({ queryKey: ["knowledge-base"] });
        setLogoutNotice("此账号已在其他标签页退出。");
      } else setLogoutNotice("");
    };
    window.addEventListener("storage", changed);
    window.addEventListener("online", retry);
    void retry();
    return () => {
      window.removeEventListener("storage", changed);
      window.removeEventListener("online", retry);
    };
  }, [queryClient, retry, updateSession]);

  const signOut = useCallback(() => {
    const current = queryClient.getQueryData<AuthSession>(authSessionQueryKey);
    if (!current) return;
    const operation = logout(current);
    updateSession(null);
    queryClient.removeQueries({ queryKey: ["knowledge-base"] });
    setLogoutNotice("已锁定本机，正在撤销登录…");
    void operation.then(() => { if (!pendingLogout()) setLogoutNotice(""); })
      .catch((error: Error) => setLogoutNotice(error.message));
  }, [queryClient, updateSession]);

  return {
    logoutNotice, retryLogout: retry,
    loading: sessionQuery.isLoading,
    session: sessionQuery.data ?? null,
    signIn,
    signInWithEmailCode,
    signUp,
    signOut,
    updateSession,
    updateDisplayName,
  };
}
