import LogoIcon from 'src/assets/img/logo.svg';
import BackIcon from 'src/assets/img/back-arrow.svg';
import React, {useState} from "react"
import Button from '../../components/Button/Button';
import Textbox from '../../components/Textbox/Textbox';
import {WelcomeForm} from './Welcome';
import * as crypto from 'src/libs/handlers/cryptography';

type Option = "welcome" | "commandStyle";

interface Props {
    select: (option: Option) => void;
    form: WelcomeForm;
    setform: (form: WelcomeForm) => void,
}

const CreatePasswordStep: React.FC<Props> = ({select, setform, form}) => {
    const [password, setPassword] = useState<string>("");
    const [error, setError] = useState("");

    const handleSubmit = async () => {
        if (!password) {
            setError("Enter a password.");
            return;
        }
        form.password = password;
        setform(form);
        select("commandStyle");
    }

    return (
        <div className="page">
            <h1>Create Password</h1>
            <LogoIcon className="logo" />
            <p>
                Your data is encrypted with a password, before it's stored on your device or in the cloud. I don't want your data. I just want to ensure you are the only one who can ever see it. To get started, please create your password.
            </p>
            <form onSubmit={(event) => {event.preventDefault(); void handleSubmit();}}>
                <div className="password-input">
                    <Textbox variant="password" placeholder="Password..." onChange={(e) => {setPassword(e.target.value);}} onSubmit={handleSubmit} />
                </div>
                <div className="continue-button">
                    <Button type="button" onClick={handleSubmit} label="Continue" />
                </div>
                {error && <p role="alert">{error}</p>}
            </form>
            <div className="back-button">
                <Button onClick={() => select("welcome")} variant="borderless" icon={<BackIcon />} label="Back" />
            </div>
        </div>
    )
}

export default CreatePasswordStep;

