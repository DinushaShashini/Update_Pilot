import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './auth/AuthContext';
import { Layout } from './components/Layout';
import { Overview } from './pages/Overview';
import { Applications } from './pages/Applications';
import { Updates } from './pages/Updates';
import { History } from './pages/History';
import { Settings } from './pages/Settings';
import { NotFoundPage } from './pages/NotFoundPage';

export const App: React.FC = () => {
  return (
    <BrowserRouter>
      <AuthProvider showLoadingScreen={true}>
        <Routes>
          {/* Redirect /login directly to dashboard */}
          <Route path="/login" element={<Navigate to="/" replace />} />

          {/* Main dashboard routes (no login gate) */}
          <Route path="/" element={<Layout />}>
            <Route index element={<Overview />} />
            <Route path="applications" element={<Applications />} />
            <Route path="updates" element={<Updates />} />
            <Route path="history" element={<History />} />
            <Route path="settings" element={<Settings />} />
          </Route>

          {/* Fallback 404 route */}
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
};

export default App;
