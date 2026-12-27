import { useCallback, useEffect, useRef, useState } from 'react';
import { AttendanceRecord, AttendanceStatus } from '../types';
import { supabase } from './supabase';

const CACHE_KEY = 'church_attendance';
const LEGACY_BACKUP_KEY = 'church_attendance_before_sync_fix';
const POLL_MS = 15000;

type AttendanceInput = Omit<AttendanceRecord, 'id' | 'registeredAt'>;
type SyncStatus = 'connecting' | 'synced' | 'unavailable';

const keyOf = (r: Pick<AttendanceRecord, 'memberId' | 'date'>) => JSON.stringify([r.memberId, r.date]);

// A identidade funcional é membro + culto, não o UUID de uma versão do registro.
export function canonicalAttendance(records: AttendanceRecord[]): AttendanceRecord[] {
  const byKey = new Map<string, AttendanceRecord>();
  for (const record of records) {
    const key = keyOf(record);
    const previous = byKey.get(key);
    if (!previous || Number(record.registeredAt) >= Number(previous.registeredAt)) {
      byKey.set(key, record);
    }
  }
  return [...byKey.values()].filter(r => r.status !== AttendanceStatus.NOT_REGISTERED);
}

function readCache(): AttendanceRecord[] {
  try {
    const data = JSON.parse(localStorage.getItem(CACHE_KEY) || '[]');
    return Array.isArray(data) ? canonicalAttendance(data) : [];
  } catch {
    return [];
  }
}

function cacheConfirmed(records: AttendanceRecord[]) {
  try {
    // Preserva uma cópia anterior à correção caso algum aparelho tenha dados só locais.
    const previous = localStorage.getItem(CACHE_KEY);
    if (previous !== null && localStorage.getItem(LEGACY_BACKUP_KEY) === null) {
      localStorage.setItem(LEGACY_BACKUP_KEY, previous);
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(records));
  } catch (error) {
    console.warn('Não foi possível gravar o cache de frequência:', error);
  }
}

async function readAttendance(): Promise<AttendanceRecord[]> {
  if (!supabase) throw new Error('Supabase não configurado.');
  const records: AttendanceRecord[] = [];
  const limit = 1000;
  for (let offset = 0; ; offset += limit) {
    const { data, error } = await supabase.from('attendance').select('*')
      .order('id', { ascending: true }).range(offset, offset + limit - 1);
    if (error) throw error;
    records.push(...(data || []) as AttendanceRecord[]);
    if (!data || data.length < limit) break;
  }
  return canonicalAttendance(records);
}

function errorMessage(error: unknown): string {
  return typeof error === 'object' && error !== null && 'message' in error
    ? String(error.message) : 'Verifique sua conexão.';
}

export function useAttendanceSync() {
  const [attendance, setAttendance] = useState<AttendanceRecord[]>(readCache);
  const [attendanceLoading, setAttendanceLoading] = useState(true);
  const [attendanceSync, setAttendanceSync] = useState<SyncStatus>('connecting');
  const [pendingWrites, setPendingWrites] = useState(0);
  const confirmed = useRef(attendance);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const refreshPending = useRef<Promise<void> | null>(null);
  const refreshRequested = useRef(false);
  const mounted = useRef(false);

  // Leituras e gravações locais são serializadas: uma leitura iniciada antes de uma
  // gravação nunca chega depois dela e substitui uma confirmação mais recente.
  const enqueue = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(operation);
    queue.current = next.catch(() => undefined);
    return next;
  }, []);

  const publish = useCallback((records: AttendanceRecord[]) => {
    const next = canonicalAttendance(records);
    confirmed.current = next;
    if (mounted.current) setAttendance(next);
    cacheConfirmed(next);
  }, []);

  const refreshAttendance = useCallback(function refresh(): Promise<void> {
    if (refreshPending.current) {
      refreshRequested.current = true;
      return refreshPending.current;
    }
    const task = enqueue(async () => {
      try {
        const rows = await readAttendance();
        if (mounted.current) {
          publish(rows);
          setAttendanceSync('synced');
        }
      } catch (error) {
        console.warn('Falha ao sincronizar frequência:', errorMessage(error));
        if (mounted.current) setAttendanceSync('unavailable');
      } finally {
        if (mounted.current) setAttendanceLoading(false);
      }
    });
    refreshPending.current = task;
    void task.finally(() => {
      if (refreshPending.current === task) {
        refreshPending.current = null;
        if (mounted.current && refreshRequested.current) {
          refreshRequested.current = false;
          void refresh();
        }
      }
    });
    return task;
  }, [enqueue, publish]);

  useEffect(() => {
    mounted.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const schedule = () => {
      if (!active) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        if (active) void refreshAttendance();
      }, 200);
    };

    void refreshAttendance();
    const channel = supabase?.channel('attendance-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'attendance' }, schedule)
      .subscribe(status => {
        if (status === 'SUBSCRIBED') schedule();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') schedule();
      });

    const onVisible = () => {
      if (document.visibilityState === 'visible') schedule();
    };
    const onOffline = () => setAttendanceSync('unavailable');
    window.addEventListener('focus', schedule);
    window.addEventListener('online', schedule);
    window.addEventListener('offline', onOffline);
    document.addEventListener('visibilitychange', onVisible);
    const poll = setInterval(onVisible, POLL_MS);

    return () => {
      active = false;
      mounted.current = false;
      if (timer) clearTimeout(timer);
      clearInterval(poll);
      window.removeEventListener('focus', schedule);
      window.removeEventListener('online', schedule);
      window.removeEventListener('offline', onOffline);
      document.removeEventListener('visibilitychange', onVisible);
      if (channel) void supabase?.removeChannel(channel);
    };
  }, [refreshAttendance]);

  const write = async (operation: () => Promise<void>) => {
    setPendingWrites(n => n + 1);
    try {
      await enqueue(async () => {
        if (!supabase) throw new Error('O banco de dados não está configurado. Nada foi salvo.');
        await operation();
      });
    } catch (error) {
      if (mounted.current) setAttendanceSync('unavailable');
      alert('Não foi possível confirmar a frequência no banco: ' + errorMessage(error));
      throw error;
    } finally {
      if (mounted.current) setPendingWrites(n => Math.max(0, n - 1));
      // Mesmo após falha, reconcilia o estado: não restaura um snapshot antigo.
      void refreshAttendance();
    }
  };

  const updateAttendance = (input: AttendanceInput) => write(async () => {
    const db = supabase!;
    const match = { memberId: input.memberId, date: input.date };
    const key = keyOf(input);
    if (input.status === AttendanceStatus.NOT_REGISTERED) {
      const { error } = await db.from('attendance').delete().match({ ...match, unitId: input.unitId });
      if (error) throw error;
      const { data: remaining, error: checkError } = await db.from('attendance')
        .select('id').match({ ...match, unitId: input.unitId }).limit(1);
      if (checkError) throw checkError;
      if (remaining?.length) throw new Error('O registro ainda existe no banco. Verifique as permissões ou tente novamente.');
      publish(confirmed.current.filter(r => !(keyOf(r) === key && r.unitId === input.unitId)));
      return;
    }

    const fields = {
      unitId: input.unitId,
      status: input.status,
      justificationText: input.status === AttendanceStatus.JUSTIFIED ? (input.justificationText || '') : null,
      registeredAt: Date.now()
    };
    // UPDATE preserva o ID existente. Em uma criação concorrente, a restrição
    // única membro/data permite tentar novamente como UPDATE, sem trocar o ID.
    const updateExisting = () => db.from('attendance').update(fields).match(match).select().maybeSingle();
    let result = await updateExisting();
    if (result.error) throw result.error;
    if (!result.data) {
      result = await db.from('attendance').insert({ ...match, ...fields, id: crypto.randomUUID() }).select().single();
      if (result.error?.code === '23505') result = await updateExisting();
    }
    if (result.error) throw result.error;
    if (!result.data) throw new Error('O banco não confirmou o registro.');
    publish([...confirmed.current.filter(r => keyOf(r) !== key), result.data as AttendanceRecord]);
  });

  const batchUpdateAttendance = (records: AttendanceRecord[]) => write(async () => {
    const db = supabase!;
    const rows = canonicalAttendance(records);
    // A chamada em massa marca somente pendentes, sem sobrescrever presenças,
    // faltas ou justificativas confirmadas por outro aparelho.
    for (let start = 0; start < rows.length; start += 100) {
      const chunk = rows.slice(start, start + 100);
      const { data, error } = await db.from('attendance').upsert(chunk, {
        onConflict: 'memberId,date', ignoreDuplicates: true
      }).select();
      if (error) throw error;
      if (data?.length) {
        const keys = new Set(data.map(r => keyOf(r as AttendanceRecord)));
        publish([...confirmed.current.filter(r => !keys.has(keyOf(r))), ...data as AttendanceRecord[]]);
      }
      // Compatibilidade com versões antigas que deixavam NÃO REGISTRADO no banco.
      for (const row of chunk) {
        if (data?.some(r => keyOf(r as AttendanceRecord) === keyOf(row))) continue;
        const { data: changed, error: updateError } = await db.from('attendance')
          .update({ status: row.status, justificationText: row.justificationText ?? null, registeredAt: Date.now() })
          .match({ memberId: row.memberId, date: row.date, unitId: row.unitId, status: AttendanceStatus.NOT_REGISTERED })
          .select();
        if (updateError) throw updateError;
        if (changed?.length) publish([...confirmed.current.filter(r => keyOf(r) !== keyOf(row)), ...changed as AttendanceRecord[]]);
      }
    }
  });

  const clearAttendanceForDate = (unitId: string, date: string) => write(async () => {
    const db = supabase!;
    const { error } = await db.from('attendance').delete().match({ unitId, date });
    if (error) throw error;
    const { data: remaining, error: checkError } = await db.from('attendance').select('id').match({ unitId, date }).limit(1);
    if (checkError) throw checkError;
    if (remaining?.length) throw new Error('Ainda existem registros nesse dia. Verifique as permissões ou tente novamente.');
    publish(confirmed.current.filter(r => !(r.unitId === unitId && r.date === date)));
  });

  return {
    attendance, attendanceLoading, attendanceSync, pendingWrites, refreshAttendance,
    updateAttendance, batchUpdateAttendance, clearAttendanceForDate
  };
}
