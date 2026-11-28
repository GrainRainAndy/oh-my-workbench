import {useEffect,useState} from 'react';
import {hostApiVersion} from '@omw/sdk';
import {ViewIcon} from '@omw/ui-kit';
import asset from './probe.svg';
import './view.css';

export default function Probe(){
  const [count,setCount]=useState(0);
  const [chunk,setChunk]=useState('');
  useEffect(()=>{import('./chunk.js').then(module=>setChunk(module.value));},[]);
  return <div className="plugin-probe"><ViewIcon kind="note"/><img alt="Plugin asset" src={new URL(asset,import.meta.url)}/><button onClick={()=>setCount(count+1)}>{count}</button><span>{hostApiVersion} {chunk}</span></div>;
}
