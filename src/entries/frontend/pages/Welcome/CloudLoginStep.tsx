import React, {FormEvent, useState} from "react";
import LogoIcon from 'src/assets/img/logo.svg';
import BackIcon from 'src/assets/img/back-arrow.svg';
import Button from "../../components/Button/Button";

type Option = "welcome" | "commandStyle";

interface Props {
    select: (option: Option) => void;
}

const CloudLoginStep: React.FC<Props> = ({select}) => {
    const [error, setError] = useState("");
    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setError("Cloud login is not available yet.");
    }

    return (
        <div className="page">
            <h1>Cloud Login</h1>
            <LogoIcon className="logo" />
            <form onSubmit={handleSubmit}>
                <input type="email" placeholder="Email..." name="email" required />
                <input type="password" placeholder="Password..." name="password" required />
                <button type="submit">Continue</button>
                {error && <p role="alert">{error}</p>}
            </form>
            <div className="back-button">
                <Button onClick={() => select("welcome")} variant="borderless" icon={<BackIcon />} label="Back" />
            </div>
        </div>
    );
}

export default CloudLoginStep;

