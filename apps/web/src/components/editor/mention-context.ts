import { createContext } from 'react';
import type { MentionEnvironment } from '../../page-mentions.js';

export const MentionEnvironmentContext = createContext<MentionEnvironment | null>(null);
