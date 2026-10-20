import 'dotenv/config'; 
import express from 'express';
import cors from 'cors';

const app = express();

app.use(cors({origin:process.env.FRONTEND_URL}));
app.use(express.json());

app.get("/api/health",(req,res)=>{
res.json({status:"ok",message:"receipter api is running"});
});

app.listen(process.env.PORT,()=>{
    console.log(`API is running on port ${process.env.PORT}`);
});