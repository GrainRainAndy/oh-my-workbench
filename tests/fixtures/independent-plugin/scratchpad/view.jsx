import {useState} from 'react';
export default function Scratchpad({services,jobs}){
  const [result,setResult]=useState('');
  async function append(){
    const text=await services.call('personal.format','1.0.0','format','independent');
    setResult(await services.call('personal.scratch','1.0.0','append',text));
  }
  return <div className="scratch-probe"><button onClick={append}>Append note</button>
    <button onClick={()=>jobs.submit('export','export-notes',[])}>Export notes</button><output>{result}</output></div>;
}
