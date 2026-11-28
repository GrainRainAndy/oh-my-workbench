import React from 'react';
import {ViewIcon} from '../../../packages/ui-kit/src/index.jsx';

export default function ManagerBackButton({label,onClick}){
  return <button type="button" id="manager-back" className="back-button"
    aria-label={label} title={label} onClick={onClick}>
    <ViewIcon kind="left"/>
  </button>;
}
