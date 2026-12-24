import {createRoot} from "react-dom/client";
import "@fontsource-variable/inter";
import {Sidebar} from "./components/Sidebar.tsx";
import "./index.css";

createRoot(document.getElementById("root")!).render(<Sidebar />);
