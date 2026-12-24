import {createRoot} from "react-dom/client";
import "@fontsource-variable/inter";
import {Toolbar} from "./components/Toolbar.tsx";
import "./index.css";

createRoot(document.getElementById("root")!).render(<Toolbar />);
