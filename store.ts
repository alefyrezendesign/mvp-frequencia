
import { useState, useEffect } from 'react';
import { Member, CabinetFollowUp, AppSettings, Unit, Nucleo, Leader } from './types';
import { MOCK_MEMBERS, UNITS, NUCLEOS, INITIAL_SETTINGS } from './constants';

import { supabase } from './services/supabase';
import { useAttendanceSync } from './services/attendanceSync';

export function useDataStore() {
  const [members, setMembers] = useState<Member[]>([]);
  const attendanceStore = useAttendanceSync();
  const [cabinet, setCabinet] = useState<CabinetFollowUp[]>([]);
  const [settings, setSettings] = useState<AppSettings>(INITIAL_SETTINGS);
  const [leaders, setLeaders] = useState<Leader[]>([]);
  const [units] = useState<Unit[]>(UNITS);
  const [nucleos] = useState<Nucleo[]>(NUCLEOS);
  const [loading, setLoading] = useState(true);

  // Carregamento inicial dos demais dados (frequência tem sincronização própria).
  useEffect(() => {
    async function loadInitialData() {
      if (supabase) {
        try {
          console.log('🟡 [LOAD] Buscando dados do Supabase...');

          // 1. Buscas Críticas (Paralelas)
          const [
            { data: dbMembers, error: errMembers },
            { data: dbCabinet, error: errCabinet },
            { data: dbLeaders, error: errLeaders }
          ] = await Promise.all([
            // Members (usually small, but range added just in case)
            supabase.from('members').select('*').range(0, 10000),

            supabase.from('cabinet').select('*').range(0, 10000),
            supabase.from('leaders').select('*').range(0, 10000)
          ]);

          if (errMembers) throw errMembers;

          // 2. Busca Não-Crítica (Settings) - Falha silenciosa permitida
          let dbSettingsData = null;
          try {
            const { data: dbSettings } = await supabase.from('settings').select('data').maybeSingle();
            if (dbSettings) dbSettingsData = dbSettings.data;
            console.log('✅ [LOAD] Settings carregado:', !!dbSettingsData);
          } catch (e) {
            console.warn('⚠️ [LOAD] Erro ao carregar configurações (usando padrão):', e);
          }

          // 3. Atualizar Estado
          if (dbMembers) setMembers(dbMembers);
          if (dbCabinet) setCabinet(dbCabinet || []);
          if (dbSettingsData) setSettings(dbSettingsData);
          if (dbLeaders) setLeaders(dbLeaders || []);

          // 4. PERSISTIR NO LOCALSTORAGE (Cache para Offline/Fallback)
          localStorage.setItem('church_members', JSON.stringify(dbMembers || []));
          if (dbSettingsData) localStorage.setItem('church_settings', JSON.stringify(dbSettingsData));

        } catch (error) {
          console.error('❌ [LOAD] ERRO CRÍTICO no carregamento inicial:', error);
          loadFromLocalStorage();
        }
      } else {
        loadFromLocalStorage();
      }

      setLoading(false);
    }

    function loadFromLocalStorage() {
      try {
        const savedMembers = localStorage.getItem('church_members');
        const savedSettings = localStorage.getItem('church_settings');

        if (savedMembers) setMembers(JSON.parse(savedMembers));
        else setMembers(MOCK_MEMBERS);

        if (savedSettings) setSettings(JSON.parse(savedSettings));
      } catch (e) {
        console.error('❌ [LOCAL] Erro ao ler LocalStorage:', e);
      }
    }

    loadInitialData();
  }, []);

  // Realtime Subscriptions (Atualização em Tempo Real)
  useEffect(() => {
    if (!supabase) return;

    const channel = supabase.channel('db-changes')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'members' }, (payload) => {
        if (payload.eventType === 'INSERT') setMembers(prev => [...prev, payload.new as Member]);
        if (payload.eventType === 'UPDATE') setMembers(prev => prev.map(m => m.id === payload.new.id ? payload.new as Member : m));
        if (payload.eventType === 'DELETE') setMembers(prev => prev.filter(m => m.id !== payload.old.id));
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'cabinet' }, (payload) => {
        const record = payload.new as CabinetFollowUp;
        if (payload.eventType === 'INSERT' || payload.eventType === 'UPDATE') {
          setCabinet(prev => {
            const filtered = prev.filter(c => !(c.memberId === record.memberId && c.period === record.period));
            return [...filtered, record];
          });
        }
        // DELETE é complexo sem ID, vamos focar em INSERT/UPDATE que é o principal
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'settings' }, (payload) => {
        if (payload.eventType === 'UPDATE' || payload.eventType === 'INSERT') {
          setSettings((payload.new as any).data);
        }
      })
      .on('postgres_changes', { event: '*', schema: 'public', table: 'leaders' }, (payload) => {
        if (payload.eventType === 'INSERT') setLeaders(prev => [...prev, payload.new as Leader]);
        if (payload.eventType === 'UPDATE') setLeaders(prev => prev.map(l => l.id === payload.new.id ? payload.new as Leader : l));
        if (payload.eventType === 'DELETE') setLeaders(prev => prev.filter(l => l.id !== payload.old.id));
      })
      .subscribe();

    return () => {
      supabase?.removeChannel(channel);
    };
  }, []);

  // Update Methods (Salvando no Banco)
  const updateCabinetStatus = async (memberId: string, period: string, status: CabinetFollowUp['status']) => {
    const previousCabinet = [...cabinet];
    const newItem = { memberId, period, status, lastUpdate: Date.now() };

    setCabinet(prev => {
      const filtered = prev.filter(c => !(c.memberId === memberId && c.period === period));
      return [...filtered, newItem];
    });

    if (supabase) {
      try {
        const { error } = await supabase.from('cabinet').upsert(newItem);
        if (error) throw error;
      } catch (error) {
        console.error('Erro ao atualizar gabinete:', error);
        setCabinet(previousCabinet);
        alert('Erro ao salvar status do gabinete.');
      }
    }
  };

  const saveMember = async (member: Member) => {
    const previousMembers = [...members];

    setMembers(prev => {
      const exists = prev.find(m => m.id === member.id);
      return exists ? prev.map(m => m.id === member.id ? member : m) : [...prev, member];
    });

    if (supabase) {
      try {
        const { error } = await supabase.from('members').upsert(member);
        if (error) throw error;
      } catch (error: any) {
        console.error('Erro ao salvar membro:', error);
        setMembers(previousMembers);
        alert(`Erro ao salvar membro: ${error.message || 'Erro desconhecido'}`);
        throw error;
      }
    } else {
      // Fallback LocalStorage
      const current = JSON.parse(localStorage.getItem('church_members') || '[]');
      const exists = current.find((m: any) => m.id === member.id);
      const updated = exists
        ? current.map((m: any) => m.id === member.id ? member : m)
        : [...current, member];
      localStorage.setItem('church_members', JSON.stringify(updated));
    }
  };

  const batchSaveMembers = async (newMembers: Member[]) => {
    const previousMembers = [...members];
    setMembers(prev => [...prev, ...newMembers]);

    if (supabase) {
      try {
        const { error } = await supabase.from('members').insert(newMembers);
        if (error) throw error;
      } catch (error) {
        console.error('Erro ao importar membros:', error);
        setMembers(previousMembers);
        alert('Erro ao importar membros.');
        throw error;
      }
    }
  };

  const updateSettings = async (newSettings: AppSettings) => {
    const previousSettings = { ...settings };
    setSettings(newSettings);

    if (supabase) {
      try {
        const { error } = await supabase.from('settings').upsert({ id: 1, data: newSettings });
        if (error) throw error;
      } catch (error) {
        console.error('Erro ao salvar configurações:', error);
        setSettings(previousSettings);
        alert('Erro ao salvar configurações.');
      }
    } else {
      localStorage.setItem('church_settings', JSON.stringify(newSettings));
    }
  };

  const saveLeader = async (leader: Leader) => {
    const previousLeaders = [...leaders];

    setLeaders(prev => {
      const exists = prev.find(l => l.id === leader.id);
      return exists ? prev.map(l => l.id === leader.id ? leader : l) : [...prev, leader];
    });

    if (supabase) {
      try {
        const { error } = await supabase.from('leaders').upsert(leader);
        if (error) throw error;
      } catch (error: any) {
        console.error('Erro ao salvar líder:', error);
        setLeaders(previousLeaders);
        alert(`Erro ao salvar líder: ${error.message}`);
        throw error;
      }
    }
  };

  const deleteMember = async (memberId: string) => {
    const previousMembers = [...members];
    setMembers(prev => prev.filter(m => m.id !== memberId));

    if (supabase) {
      try {
        const { error } = await supabase.from('members').delete().match({ id: memberId });
        if (error) throw error;
      } catch (error) {
        console.error('Erro ao deletar membro:', error);
        setMembers(previousMembers);
        alert('Erro ao deletar membro. Verifique permissões.');
        throw error;
      }
    }
  };

  return {
    ...attendanceStore, members, cabinet, settings, units, nucleos, leaders, loading: loading || attendanceStore.attendanceLoading,
    updateCabinetStatus, saveMember, deleteMember, batchSaveMembers, setSettings: updateSettings, saveLeader
  };
}

