import AsyncStorage from '@react-native-async-storage/async-storage';
import { createContext, use, useEffect, useState, type ReactNode } from 'react';

import { getJSON } from './api';
import { FALLBACK_MODELS, NOAA, type ForecastModel } from './models';

// The chosen forecast model. It drives the map, reports, favorites and
// forecast pages alike, and is remembered on this device.
const STORAGE_KEY = 'openswells.model';

type ModelContextValue = { model: ForecastModel; models: ForecastModel[]; setModel: (id: string) => void };

const ModelContext = createContext<ModelContextValue>({ model: NOAA, models: FALLBACK_MODELS, setModel: () => {} });

export function ModelProvider({ children }: { children: ReactNode }) {
  const [models, setModels] = useState(FALLBACK_MODELS);
  const [id, setId] = useState(NOAA.id);

  useEffect(() => {
    AsyncStorage.getItem(STORAGE_KEY)
      .then((stored) => stored && setId(stored))
      .catch(() => {});
    getJSON<{ models?: ForecastModel[] }>('/api/models')
      .then((body) => {
        if (body.models?.length) setModels(body.models);
      })
      .catch(() => {}); // the fallback list stands
  }, []);

  const setModel = (next: string) => {
    setId(next);
    AsyncStorage.setItem(STORAGE_KEY, next).catch(() => {});
  };

  const model = models.find((m) => m.id === id) ?? models[0];
  return <ModelContext value={{ model, models, setModel }}>{children}</ModelContext>;
}

export const useModel = () => use(ModelContext);
