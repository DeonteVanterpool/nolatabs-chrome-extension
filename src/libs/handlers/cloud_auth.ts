// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, User } from "firebase/auth";
// TODO: Add SDKs for Firebase products that you want to use
// https://firebase.google.com/docs/web/setup#available-libraries
import Result from "true-myth/result";
import { ok, err } from "true-myth/result";
import {firebaseError} from "src/libs/logic/auth";

const app = initializeApp(__FIREBASE_CONFIG__);

export async function signupFirebase(email: string, password: string): Promise<Result<User, string>> {
    const auth = getAuth();
    return createUserWithEmailAndPassword(auth, email, password)
      .then((userCredential) => {
        return ok(userCredential.user);
      })
      .catch((error) => {
        const errorCode = error.code;
        const errorMessage = error.message;
        if (errorCode === "auth/email-already-in-use") {
            return signinFirebase(email, password);
        }
        return err(firebaseError(errorCode, errorMessage));
      });
}

export async function signinFirebase(email: string, password: string): Promise<Result<User, string>> {
    const auth = getAuth();
    return signInWithEmailAndPassword(auth, email, password)
      .then((userCredential) => {
        return ok(userCredential.user);
      })
      .catch((error) => {
        const errorCode = error.code;
        const errorMessage = error.message;
        return err(firebaseError(errorCode, errorMessage));
      });
}
