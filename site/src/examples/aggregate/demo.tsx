import { useCallback, useEffect, useState, type ChangeEvent } from 'react';
import { init, setupDemo } from './demo';

let runner: undefined | ((n: number) => Promise<void>);

export function Demo() {
    useEffect(() => {
        init().then((r) => (runner = r));
    }, []);

    const clickme = useCallback(() => {
        if (runner) {
            runner(400000);
        }
    }, []);

    // const handleSubmit = (e: ChangeEvent<unknown>) => {
    //     // Prevent the browser from reloading the page
    //     e.preventDefault();
    //     if ('postContent' in e.target && typeof e.target.postContent === 'object' && e.target.postContent !== null) {
    //         const { postContent } = e.target;
    //         if ('value' in postContent) {
    //             const { value } = postContent;
    //             if (typeof value === 'string') {
    //                 const newValue = JSON.parse(value);
    //                 setParams(newValue);
    //             }
    //         }
    //     }
    // };

    return <div></div>;
}
