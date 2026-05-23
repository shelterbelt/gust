import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { Dashboard } from "./pages/Dashboard.js";
import "./App.css";

const queryClient = new QueryClient();

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <div className="app">
        <header className="app-header">
          <h1>gmail-smart-tagging</h1>
          <span className="app-subtitle">operations console</span>
        </header>
        <main className="app-main">
          <Dashboard />
        </main>
      </div>
    </QueryClientProvider>
  );
}
